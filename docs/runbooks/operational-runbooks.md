# 1. Check detailed health endpoint
curl -s https://api.example.com/api/health/detailed | jq '.'

# Expected response structure:
# {
#   "status": "healthy|degraded|unhealthy",
#   "checks": {
#     "mongodb": {"status": "up", "latencyMs": 12},
#     "redis": {"status": "up", "latencyMs": 3},
#     "externalApi": {"status": "degraded", "latencyMs": 2500}
#   },
#   "circuitBreakers": {
#     "externalApi": {"state": "half-open", "failureCount": 3}
#   }
# }

# 2. Verify MongoDB connectivity
kubectl exec -it deploy/api -- node -e "
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  console.log('MongoDB ping:', await client.db().admin().ping());
  await client.close();
"

# 3. Check circuit breaker states via admin API
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://api.example.com/api/admin/circuit-breakers | jq '.'

# 4. Review recent deployments
kubectl rollout history deploy/api -n production
```

**Decision Tree:**
```
Health Check Failed?
├── MongoDB check failed → Go to Runbook #2
├── Redis check failed → Check Redis runbook (separate doc)
├── External API check failed → Check circuit breaker state
│   ├── OPEN → Dependency hard down, enable fallback
│   └── HALF-OPEN → Test request failing, investigate dependency
└── All checks pass but status degraded → Check custom business logic checks
```

### 1.4 Mitigation

| Action | Command | Risk |
|--------|---------|------|
| Enable degraded mode (disable non-critical features) | `kubectl set env deploy/api FEATURE_FLAGS='{"analytics":false}' -n production` | Low |
| Force circuit breaker OPEN for failing dependency | `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://api.example.com/api/admin/circuit-breakers/externalApi/force-open` | Medium |
| Scale up replicas | `kubectl scale deploy/api --replicas=10 -n production` | Low |
| Rollback last deployment | `kubectl rollout undo deploy/api -n production` | Medium |

### 1.5 Resolution
1. **Root Cause Identified:** Document in incident retrospective
2. **Fix Deployed:** Code fix or configuration change
3. **Verification:** Health endpoint returns `healthy` for 10 consecutive checks
4. **Circuit Breakers Reset:** `curl -X POST .../circuit-breakers/*/reset`
5. **Post-Incident:** Update runbook if new failure mode discovered

---

## 2. Database Connection Issues

### 2.1 Overview
**Symptom:** `MongoNetworkError`, `MongoServerSelectionError`, connection pool exhaustion, query timeouts.

**Severity:** SEV-1 (complete outage) or SEV-2 (partial degradation)  
**SLO Impact:** Availability, Latency

### 2.2 Detection
| Signal | Source | Threshold |
|--------|--------|-----------|
| Connection pool usage | `mongodb_driver_pool_in_use` / `mongodb_driver_pool_max` | > 90% for 2m |
| Connection errors | `mongodb_driver_connection_errors_total` | > 10/min |
| Query latency | `mongodb_query_duration_seconds` | p99 > 5s |
| Health check | `/api/health/detailed` → `mongodb.status = "down"` | Immediate |

**Primary Alert:** `MongoDBConnectionPoolExhaustion` (PrometheusRule)

### 2.3 Diagnosis

```bash
# 1. Verify MongoDB URI and connectivity
echo $MONGODB_URI | sed 's/:.*@/:****@/'  # Verify format (redacted)
kubectl exec -it deploy/api -n production -- nslookup $(echo $MONGODB_URI | sed -n 's/.*@\(.*\)\/.*/\1/p' | cut -d: -f1)

# 2. Check connection pool stats via admin endpoint
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://api.example.com/api/admin/db/pool-stats | jq '.'

# Expected response:
# {
#   "totalCreated": 1450,
#   "inUse": 95,
#   "available": 5,
#   "waiting": 23,
#   "maxPoolSize": 100,
#   "minPoolSize": 10
# }

# 3. Check MongoDB server status
kubectl exec -it mongodb-0 -n database -- mongosh --eval "
  db.serverStatus().connections
  db.currentOp(true).inprog.filter(op => op.secs_running > 10)
"

# 4. Review slow query logs (last 1 hour)
kubectl exec -it mongodb-0 -n database -- mongosh --eval "
  db.getSiblingDB('admin').system.profile.find(
    { ts: { \$gt: new Date(Date.now() - 3600000) }, millis: { \$gt: 1000 } }
  ).sort({ ts: -1 }).limit(20).forEach(printjson)
"

# 5. Check application logs for connection errors
kubectl logs -l app=api -n production --since=10m | grep -i "mongo\|connection\|pool" | head -50
```

**Common Root Causes:**
| Cause | Indicators | Fix |
|-------|------------|-----|
| Pool size too small | `waiting > 0`, `inUse == maxPoolSize` | Increase `MONGODB_MAX_POOL_SIZE` |
| Long-running queries | `secs_running > 30` in `currentOp` | Add indexes, optimize queries |
| Network partition | `nslookup` fails, `MongoNetworkError` | Check VPC/SG, restart pods |
| MongoDB primary stepdown | `MongoServerSelectionError` | Wait for election, verify replica set |

### 2.4 Mitigation

```bash
# 1. Immediate: Increase pool size (requires restart)
kubectl set env deploy/api MONGODB_MAX_POOL_SIZE=200 -n production
kubectl rollout restart deploy/api -n production

# 2. Kill long-running operations (CAUTION: may cause data inconsistency)
kubectl exec -it mongodb-0 -n database -- mongosh --eval "
  db.currentOp(true).inprog
    .filter(op => op.secs_running > 60 && !op.op.startsWith('getMore'))
    .forEach(op => db.killOp(op.opid))
"

# 3. Enable read preference secondaryPreferred for read-heavy workloads
kubectl set env deploy/api MONGODB_READ_PREFERENCE=secondaryPreferred -n production

# 4. Temporary: Scale down non-critical consumers
kubectl scale deploy/analytics-worker --replicas=0 -n production
```

### 2.5 Resolution
1. **Identify Root Cause:** Query pattern, pool config, or infrastructure
2. **Apply Fix:** Index creation, pool tuning, query optimization
3. **Verify:** Pool usage < 70%, no waiting connections, p99 latency < 500ms
4. **Revert Mitigations:** Restore replica counts, read preferences
5. **Document:** Add indexes to migration scripts, update pool sizing guide

---

## 3. High Latency / Timeout

### 3.1 Overview
**Symptom:** API p99 latency > 2s, client timeouts, trace spans exceeding thresholds.

**Severity:** SEV-2 (degraded) → SEV-1 (widespread timeouts)  
**SLO Impact:** Latency p99 < 2s, Error rate (timeouts) < 0.1%

### 3.2 Detection
| Signal | Source | Threshold |
|--------|--------|-----------|
| API latency p99 | `http_request_duration_seconds{quantile="0.99"}` | > 2s for 5m |
| Timeout errors | `http_requests_total{status="408"}` | > 5/min |
| Trace span duration | Jaeger/Tempo `span.duration` | > 5s |
| Queue depth | `work_queue_depth` | > 1000 |

**Primary Alert:** `HighAPILatency` (PrometheusRule)

### 3.3 Diagnosis

```bash
# 1. Get correlation ID from recent 5xx/timeout response
# Response header: X-Correlation-ID: abc-123-def-456
CORRELATION_ID="abc-123-def-456"

# 2. Query traces by correlation ID (Tempo/Jaeger)
curl -s "https://tempo.example.com/api/traces/${CORRELATION_ID}" | jq '.spans[] | {name: .name, duration: .duration, service: .serviceName, tags: .tags}'

# 3. Identify hot spans (top 10 by duration)
curl -s "https://tempo.example.com/api/traces/${CORRELATION_ID}" | jq '
  .spans | sort_by(.duration) | reverse | .[0:10] | .[] | {name, duration, serviceName}
'

# 4. Check slow query logs correlated with time window
# (Use timestamp from trace span start time)
START_TIME=$(date -d '5 minutes ago' +%s)000
END_TIME=$(date +%s)000
kubectl exec -it mongodb-0 -n database -- mongosh --eval "
  db.getSiblingDB('admin').system.profile.find({
    ts: { \$gt: new Date(${START_TIME}), \$lt: new Date(${END_TIME}) },
    millis: { \$gt: 500 }
  }).sort({ millis: -1 }).limit(10).forEach(printjson)
"

# 5. Check application metrics for specific endpoints
curl -s "https://prometheus.example.com/api/v1/query?query=histogram_quantile(0.99, rate(http_request_duration_seconds_bucket{handler=~\"/api/.*\"}[5m]))" | jq '.data.result[] | {metric: .metric.handler, value: .value[1]}'

# 6. Check for GC pressure or memory issues
kubectl top pods -l app=api -n production --containers
kubectl exec -it deploy/api -n production -- node -e "
  const v8 = require('v8');
  console.log('Heap:', v8.getHeapStatistics().used_heap_size / 1024 / 1024, 'MB');
  console.log('GC:', process.memoryUsage());
"
```

**Trace Analysis Pattern:**
```
Request (2.5s)
├── Auth Middleware (15ms) ✓
├── Rate Limit Check (8ms) ✓
├── Business Logic (2.3s) ← HOT
│   ├── MongoDB: findUsers (1.8s) ← SLOW QUERY
│   ├── Redis: getCache (45ms) ✓
│   └── External: paymentApi (400ms) ← DEPENDENCY LATENCY
└── Response Serialization (12ms) ✓
```

### 3.4 Mitigation

| Action | Target | Command |
|--------|--------|---------|
| Add database index | Slow query | `db.collection.createIndex({ "field": 1 })` |
| Enable response caching | Repeated reads | `kubectl set env deploy/api CACHE_TTL_SECONDS=300` |
| Increase timeout budgets | Downstream latency | `kubectl set env deploy/api HTTP_TIMEOUT_MS=10000` |
| Scale horizontally | CPU saturation | `kubectl scale deploy/api --replicas=15` |
| Circuit breaker fallback | Failing dependency | Auto-enabled at 50% error rate |

### 3.5 Resolution
1. **Root Cause:** Missing index, N+1 query, downstream latency, resource saturation
2. **Fix:** Index creation, query refactor, caching layer, capacity increase
3. **Verify:** p99 < 500ms for 30 minutes, no timeout errors
4. **Regression Test:** Load test with production-like traffic
5. **Document:** Add query patterns to avoid, update capacity planning

---

## 4. Rate Limit Triggered

### 4.1 Overview
**Symptom:** HTTP 429 responses, `X-RateLimit-Remaining: 0`, client complaints.

**Severity:** SEV-3 (single tenant) → SEV-2 (widespread)  
**SLO Impact:** Availability for affected clients

### 4.2 Detection
| Signal | Source | Threshold |
|--------|--------|-----------|
| 429 response rate | `http_requests_total{status="429"}` | > 10/min |
| Rate limit headers | Response `X-RateLimit-Remaining` | = 0 |
| Client complaints | Support tickets | > 3 in 15m |

**Primary Alert:** `RateLimitExceeded` (PrometheusRule)

### 4.3 Diagnosis

```bash
# 1. Identify affected clients from logs
kubectl logs -l app=api -n production --since=15m | grep "429" | \
  awk '{print $NF}' | sort | uniq -c | sort -rn | head -20

# 2. Check rate limit configuration for specific client
CLIENT_IP="203.0.113.42"
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" \
  "https://api.example.com/api/admin/rate-limits/client/${CLIENT_IP}" | jq '.'

# Expected response:
# {
#   "identifier": "203.0.113.42",
#   "tier": "premium",
#   "limits": {
#     "requests": 1000,
#     "windowMs": 60000,
#     "remaining": 0,
#     "resetAt": "2024-01-15T10:30:00Z"
#   },
#   "currentUsage": 1000
# }

# 3. Verify X-Forwarded-For handling (load balancer → API)
kubectl logs -l app=api -n production --since=5m | \
  grep "X-Forwarded-For" | head -5

# 4. Check if legitimate traffic spike (marketing campaign, webhook burst)
curl -s "https://prometheus.example.com/api/v1/query?query=rate(http_requests_total{handler=\"/api/webhooks\"}[5m])" | jq '.data.result[].value[1]'

# 5. Review rate limit tiers and configuration
kubectl get configmap rate-limit-config -n production -o yaml
```

**Rate Limit Tiers:**
| Tier | Requests/Min | Burst | Use Case |
|------|--------------|-------|----------|
| Free | 60 | 10 | Public API |
| Basic | 300 | 50 | Standard apps |
| Premium | 1000 | 200 | High-volume apps |
| Enterprise | 5000 | 1000 | Strategic partners |
| Internal | Unlimited | - | Internal services |

### 4.4 Mitigation