import { pollJob } from '../../server/verify-core.js';

export default async function handler(req, res) {
  const body = req.method === 'POST' ? req.body : req.query;
  const token = body?.token || process.env.APIFY_TOKEN || '';
  if (!token) {
    return res.status(503).json({
      error: 'No Apify token configured. Add your token in the dashboard.',
      type: 'not-configured',
    });
  }
  if (!body?.runId) {
    return res.status(400).json({ error: 'runId is required.' });
  }
  try {
    const result = await pollJob({
      runId: body.runId,
      datasetId: body.datasetId || null,
      emails: body.emails || [],
      token,
    });
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status && err.status >= 400 ? err.status : 502).json({ error: err.message });
  }
}
