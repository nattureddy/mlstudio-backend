import express from 'express';
import fetch from 'node-fetch';
import FormData from 'form-data';
import { createClient } from '@supabase/supabase-js';
import { authenticate } from '../middlewares/auth.js';

const router = express.Router();

// Python training service URL
const PYTHON_API_URL = process.env.PYTHON_API_URL || 'http://localhost:5001';

// Helper: create a Supabase client with user token (for RLS)
function getSupabaseClientWithAuth(userToken) {
  return createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY,
    {
      global: {
        headers: {
          Authorization: userToken ? `Bearer ${userToken}` : undefined,
        },
      },
    }
  );
}

// Helper: download Supabase storage file as text
async function downloadStorageFileAsText(supabaseClient, bucket, path) {
  const { data, error } = await supabaseClient.storage.from(bucket).download(path);
  if (error || !data) {
    const errMsg = error ? error.message : 'No data returned from storage download';
    throw new Error(`Failed to download file from storage: ${errMsg}`);
  }
  const arrayBuffer = await data.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  return buffer.toString('utf8');
}

// Helper: parse CSV preview for first N rows
function parseCsvPreview(csvText, maxRows = 5) {
  if (!csvText) return { headers: [], rows: [] };
  const normalized = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const lines = normalized.split('\n').filter(Boolean);
  if (lines.length === 0) return { headers: [], rows: [] };

  const rawHeaders = lines[0].split(',').map(h => h.trim().replace(/(^"|"$)/g, ''));
  const rows = [];
  for (let i = 1; i < Math.min(lines.length, maxRows + 1); i++) {
    const cols = lines[i].split(',').map(c => c.trim().replace(/(^"|"$)/g, ''));
    const rowObj = {};
    for (let j = 0; j < rawHeaders.length; j++) {
      rowObj[rawHeaders[j]] = cols[j] !== undefined ? cols[j] : '';
    }
    rows.push(rowObj);
  }
  const headers = rawHeaders.map(h => h.replace(/\r/g, '').trim());
  return { headers, rows };
}

// --- GET /datasets
router.get('/datasets', authenticate, async (req, res) => {
  try {
    const userToken = req.headers.authorization?.split(' ')[1];
    const supabaseUser = getSupabaseClientWithAuth(userToken);

    const { data: datasets, error } = await supabaseUser
      .from('datasets')
      .select('id, filename')
      .order('uploaded_at', { ascending: false });

    if (error) {
      console.error('Supabase datasets fetch error:', error);
      return res.status(500).json({ error: 'Failed to fetch datasets' });
    }

    return res.json(datasets || []);
  } catch (err) {
    console.error('GET /datasets error:', err);
    return res.status(500).json({ error: err.message || 'Server error' });
  }
});

// --- GET /columns/:datasetId
router.get('/columns/:datasetId', authenticate, async (req, res) => {
  try {
    const datasetId = req.params.datasetId;
    const userToken = req.headers.authorization?.split(' ')[1];
    const supabaseUser = getSupabaseClientWithAuth(userToken);

    const { data: dataset, error: metaErr } = await supabaseUser
      .from('datasets')
      .select('storage_path')
      .eq('id', datasetId)
      .single();

    if (metaErr || !dataset) {
      console.error('Dataset metadata fetch error:', metaErr);
      return res.status(404).json({ error: 'Dataset not found or access denied' });
    }

    const csvText = await downloadStorageFileAsText(supabaseUser, 'datasets', dataset.storage_path);
    const { headers } = parseCsvPreview(csvText, 1);
    const cleanHeaders = headers.map(h => String(h).replace(/\r/g, '').trim());

    return res.json({ columns: cleanHeaders });
  } catch (err) {
    console.error('GET /columns error:', err);
    return res.status(500).json({ error: err.message || 'Failed to fetch columns' });
  }
});

// --- GET /preview/:datasetId
router.get('/preview/:datasetId', authenticate, async (req, res) => {
  try {
    const datasetId = req.params.datasetId;
    const userToken = req.headers.authorization?.split(' ')[1];
    const supabaseUser = getSupabaseClientWithAuth(userToken);

    const { data: dataset, error: metaErr } = await supabaseUser
      .from('datasets')
      .select('storage_path')
      .eq('id', datasetId)
      .single();

    if (metaErr || !dataset) {
      console.error('Dataset metadata fetch error:', metaErr);
      return res.status(404).json({ error: 'Dataset not found or access denied' });
    }

    const csvText = await downloadStorageFileAsText(supabaseUser, 'datasets', dataset.storage_path);
    const preview = parseCsvPreview(csvText, 5);

    const normalizedRows = preview.rows.map(row => {
      const n = {};
      Object.keys(row).forEach(k => {
        n[String(k).replace(/\r/g, '').trim()] = row[k];
      });
      return n;
    });

    return res.json({ rows: normalizedRows });
  } catch (err) {
    console.error('GET /preview error:', err);
    return res.status(500).json({ error: err.message || 'Failed to fetch preview' });
  }
});

// --- POST /train
router.post('/train', authenticate, async (req, res) => {
  try {
    const body = req.body;
    const { datasetId, target_variable, algorithm } = body;
    const user_id = req.user.id;

    if (!datasetId || !algorithm || !user_id) {
      return res.status(400).json({ error: 'datasetId, algorithm, and user ID are required' });
    }

    const userToken = req.headers.authorization?.split(' ')[1];
    const supabaseUser = getSupabaseClientWithAuth(userToken);

    const { data: dataset, error: metaErr } = await supabaseUser
      .from('datasets')
      .select('storage_path')
      .eq('id', datasetId)
      .eq('user_id', user_id)
      .single();

    if (metaErr || !dataset) {
      console.error('Dataset metadata fetch error:', metaErr);
      return res.status(404).json({ error: 'Dataset not found or access denied' });
    }

    const csvText = await downloadStorageFileAsText(supabaseUser, 'datasets', dataset.storage_path);
    const cleanedCsvText = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    const payload = {
      csv_data: cleanedCsvText,
      target_variable: target_variable ? String(target_variable).trim() : '',
      algorithm,
      params: body.params || {},
      preprocessing: body.preprocessing || {},
      train_test_split: typeof body.train_test_split === 'number' ? body.train_test_split : 0.25,
      random_state: typeof body.random_state === 'number' ? body.random_state : 42,
      user_id
    };

    const pyResp = await fetch(`${PYTHON_API_URL}/train`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const contentType = pyResp.headers.get('content-type') || '';
    if (!pyResp.ok) {
      if (contentType.includes('application/json')) {
        const errJson = await pyResp.json();
        console.error('Python service returned error JSON:', errJson);
        return res.status(pyResp.status).json(errJson);
      } else {
        const text = await pyResp.text();
        console.error('Python service returned non-JSON error:', text.slice(0, 1000));
        return res.status(500).json({
          error: 'Python training service error (non-JSON). Check Python server logs.',
          details: text.slice(0, 1000),
        });
      }
    }

    const resultJson = await pyResp.json();
    return res.json(resultJson);
  } catch (err) {
    console.error('POST /train error:', err);
    return res.status(500).json({ error: err.message || 'Failed to run training' });
  }
});

// --- POST /save-model
router.post('/save-model', authenticate, async (req, res) => {
  try {
    const { temp_model_id, model_name } = req.body; // Correctly get temp_model_id and model_name
    const user_id = req.user.id; // Correctly get user_id from the authenticated request

    if (!temp_model_id || !user_id || !model_name) {
      return res.status(400).json({ error: "Temporary model ID, user ID, and model name are required." });
    }

    const pyResp = await fetch(`${PYTHON_API_URL}/save-model`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ temp_model_id, user_id, model_name }),
    });

    const contentType = pyResp.headers.get('content-type') || '';
    if (!pyResp.ok) {
      if (contentType.includes('application/json')) {
        const errJson = await pyResp.json();
        console.error('Python save service returned error JSON:', errJson);
        return res.status(pyResp.status).json(errJson);
      } else {
        const text = await pyResp.text();
        console.error('Python save service returned non-JSON error:', text.slice(0, 1000));
        return res.status(500).json({
          error: 'Python saving service error (non-JSON). Check Python server logs.',
          details: text.slice(0, 1000),
        });
      }
    }

    const resultJson = await pyResp.json();
    return res.json(resultJson);
  } catch (err) {
    console.error('POST /save-model error:', err);
    return res.status(500).json({ error: err.message || 'Failed to save model' });
  }
});

export default router;