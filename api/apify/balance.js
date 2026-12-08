import { getAccountBalance } from '../../server/apify.js';

export default async function handler(req, res) {
  const token = (req.method === 'POST' ? req.body?.token : req.query?.token) || process.env.APIFY_TOKEN || '';
  if (!token) {
    return res.status(503).json({
      error: 'No Apify token configured. Add your token in the dashboard.',
      type: 'not-configured',
    });
  }
  try {
    const balance = await getAccountBalance(token);
    return res.status(200).json(balance);
  } catch (err) {
    return res.status(err.status && err.status >= 400 ? err.status : 502).json({
      error: err.message,
      type: err.type || 'error',
    });
  }
}
