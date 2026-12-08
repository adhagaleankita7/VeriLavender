import { startJob } from '../../server/verify-core.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  const token = req.body?.token || process.env.APIFY_TOKEN || '';
  if (!token) {
    return res.status(503).json({
      error: 'No Apify token configured. Add your token in the dashboard.',
      type: 'not-configured',
    });
  }
  try {
    const job = await startJob({ emails: req.body?.emails || [], token });
    return res.status(201).json(job);
  } catch (err) {
    return res.status(err.statusCode || err.status || 500).json({ error: err.message });
  }
}
