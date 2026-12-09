import { telemetryService } from '../services/telemetryService.js';

export function tracingMiddleware(req, res, next) {
  const extractedContext = telemetryService.extractContext(req.headers);
  
  const spanName = `${req.method} ${req.route?.path || req.path}`;
  const span = telemetryService.tracer.startSpan(spanName, {
    attributes: {
      'http.method': req.method,
      'http.route': req.route?.path || req.path,
      'http.target': req.originalUrl || req.url,
      'http.scheme': req.protocol,
      'net.peer.ip': req.ip || req.socket?.remoteAddress,
    },
  }, extractedContext);

  if (req.correlationId) {
    span.setAttribute('correlation.id', req.correlationId);
  }

  telemetryService.injectContext({}, (headers) => {
    Object.entries(headers).forEach(([key, value]) => {
      res.setHeader(key, value);
    });
  }, span.spanContext());

  const endSpan = (statusCode) => {
    span.setAttribute('http.status_code', statusCode);
    span.end();
  };

  const onFinish = () => endSpan(res.statusCode);
  const onClose = () => endSpan(res.statusCode);
  const onError = (err) => {
    span.recordException(err);
    span.setStatus({ code: telemetryService.api.SpanStatusCode.ERROR, message: err.message });
    endSpan(res.statusCode || 500);
  };

  res.on('finish', onFinish);
  res.on('close', onClose);
  res.on('error', onError);

  req.span = span;
  req.traceContext = span.spanContext();

  next();
}