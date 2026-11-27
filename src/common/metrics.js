import client from 'prom-client';

/**
 * Prometheus metrics (SRS §9: p95 latency, message delivery, job health). Served at
 * GET /metrics; label values are route templates and fixed names, never IDs or user input.
 */
export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: 'zuneio_' });

export const metrics = {
  httpDuration: new client.Histogram({
    name: 'zuneio_http_request_duration_seconds',
    help: 'HTTP request duration by route template',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [registry],
  }),
  realtimeConnections: new client.Gauge({
    name: 'zuneio_realtime_connections',
    help: 'Open realtime connections on this instance',
    registers: [registry],
  }),
  messagesSent: new client.Counter({ name: 'zuneio_messages_sent_total', help: 'Chat messages accepted', registers: [registry] }),
  messageDeliverySeconds: new client.Histogram({
    name: 'zuneio_message_delivery_seconds',
    help: 'Time from send to acknowledgement by an online recipient device',
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    registers: [registry],
  }),
  messageSafetyFlags: new client.Counter({
    name: 'zuneio_message_safety_flags_total',
    help: 'Chat safety signals detected at send time',
    labelNames: ['flag'],
    registers: [registry],
  }),
  messagesBlocked: new client.Counter({
    name: 'zuneio_messages_blocked_total',
    help: 'Sends refused by anti-spam controls',
    labelNames: ['reason'],
    registers: [registry],
  }),
  casesAutoEscalated: new client.Counter({
    name: 'zuneio_cases_auto_escalated_total',
    help: 'Moderation cases opened or raised by automated chat safety signals',
    registers: [registry],
  }),
  pushes: new client.Counter({
    name: 'zuneio_push_notifications_total',
    help: 'Push notification outcomes',
    labelNames: ['outcome'],
    registers: [registry],
  }),
  jobs: new client.Counter({ name: 'zuneio_jobs_total', help: 'Background job outcomes', labelNames: ['job', 'outcome'], registers: [registry] }),
};

/** Records request latency once the response is sent. */
export function httpMetrics(req, res, next) {
  const end = metrics.httpDuration.startTimer();
  res.on('finish', () => {
    const route = req.route ? `${req.baseUrl}${req.route.path}` : 'unmatched';
    end({ method: req.method, route, status: String(res.statusCode) });
  });
  next();
}
