'use strict';

const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
const { BatchSpanProcessor } = require('@opentelemetry/sdk-trace-base');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
const { ConsoleSpanExporter } = require('@opentelemetry/sdk-trace-base');
const { Resource } = require('@opentelemetry/resources');
const { SemanticResourceAttributes } = require('@opentelemetry/semantic-conventions');
const { trace, propagation, context } = require('@opentelemetry/api');
const { W3CTraceContextPropagator } = require('@opentelemetry/core');

const config = require('../config/env');

class TelemetryService {
  constructor() {
    this.provider = null;
    this.tracer = null;
    this.initialized = false;
  }

  initialize() {
    if (this.initialized) {
      return this;
    }

    const resource = new Resource({
      [SemanticResourceAttributes.SERVICE_NAME]: config.serviceName || 'backend-service',
      [SemanticResourceAttributes.SERVICE_VERSION]: config.serviceVersion || '1.0.0',
      [SemanticResourceAttributes.DEPLOYMENT_ENVIRONMENT]: config.nodeEnv || 'development',
    });

    this.provider = new NodeTracerProvider({ resource });

    const exporter = this._createExporter();
    const spanProcessor = new BatchSpanProcessor(exporter, {
      maxQueueSize: 2048,
      maxExportBatchSize: 512,
      scheduledDelayMillis: 5000,
      exportTimeoutMillis: 30000,
    });

    this.provider.addSpanProcessor(spanProcessor);
    this.provider.register({
      propagator: new W3CTraceContextPropagator(),
    });

    this.tracer = this.provider.getTracer(config.serviceName || 'backend-service');
    this.initialized = true;

    return this;
  }

  _createExporter() {
    const isProduction = config.nodeEnv === 'production';
    const otlpEndpoint = config.otlpEndpoint || 'http://localhost:4318/v1/traces';

    if (isProduction && otlpEndpoint) {
      return new OTLPTraceExporter({
        url: otlpEndpoint,
        headers: config.otlpHeaders || {},
      });
    }

    return new ConsoleSpanExporter();
  }

  startSpan(name, attributes = {}, options = {}) {
    if (!this.initialized) {
      this.initialize();
    }

    const spanOptions = {
      attributes: {
        ...attributes,
        'service.name': config.serviceName || 'backend-service',
      },
      ...options,
    };

    return this.tracer.startSpan(name, spanOptions);
  }

  startActiveSpan(name, attributes = {}, callback, options = {}) {
    if (!this.initialized) {
      this.initialize();
    }

    return this.tracer.startActiveSpan(name, attributes, options, callback);
  }

  getCurrentSpan() {
    return trace.getSpan(context.active());
  }

  getTracer() {
    if (!this.initialized) {
      this.initialize();
    }
    return this.tracer;
  }

  injectContext(carrier = {}) {
    propagation.inject(context.active(), carrier);
    return carrier;
  }

  extractContext(carrier = {}) {
    return propagation.extract(context.active(), carrier);
  }

  async shutdown() {
    if (this.provider) {
      await this.provider.shutdown();
      this.initialized = false;
    }
  }

  async forceFlush() {
    if (this.provider) {
      await this.provider.forceFlush();
    }
  }
}

const telemetryService = new TelemetryService();

module.exports = telemetryService;