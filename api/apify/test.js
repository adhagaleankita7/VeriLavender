import { testConnection } from '../../server/apify.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  const token = req.body?.token || process.env.APIFY_TOKEN || '';
  const result = await testConnection(token);
  return res.status(200).json(result);
}
