import express from 'express';
import multer from 'multer';
import { createClient } from '@supabase/supabase-js';
import csvParser from 'csv-parser';
import { Readable } from 'stream';
import { authenticate } from '../middlewares/auth.js';

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage() });

// Upload dataset with metadata insert
router.post('/upload', authenticate, upload.single('dataset'), async (req, res) => {
  try {
    const userToken = req.headers.authorization?.split(' ')[1];
    if (!userToken) return res.status(401).json({ error: 'Authorization token missing' });

    const supabaseUser = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY, 
      { global: { headers: { Authorization: `Bearer ${userToken}` } } }
    );

    const userId = req.user.id;
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No file uploaded' });

    const filePath = `${userId}/datasets/${Date.now()}-${file.originalname}`;

    // Count rows and columns before uploading
    let rowsCount = 0;
    let columnsCount = 0;
    const fileStream = new Readable();
    fileStream.push(file.buffer);
    fileStream.push(null);

    const dataRows = [];
    await new Promise((resolve, reject) => {
      fileStream.pipe(csvParser())
        .on('headers', (headers) => {
          columnsCount = headers.length;
        })
        .on('data', (row) => {
          rowsCount++;
          // Also store a few rows for preview if needed later
          if (dataRows.length < 10) {
            dataRows.push(row);
          }
        })
        .on('end', () => {
          resolve();
        })
        .on('error', (err) => {
          reject(err);
        });
    });

    const { error: storageError } = await supabaseUser.storage
      .from('datasets')
      .upload(filePath, file.buffer, {
        contentType: file.mimetype,
        upsert: false,
      });
    if (storageError) {
      console.error('Storage upload error:', storageError);
      return res.status(500).json({ error: storageError.message });
    }

    // Insert metadata with row, column counts, and file size
    const { data, error: insertError } = await supabaseUser
      .from('datasets')
      .insert([
        {
          user_id: userId,
          filename: file.originalname,
          storage_path: filePath,
          size: file.size,
          rows: rowsCount,
          columns: columnsCount,
        },
      ])
      .select();

    if (insertError) {
      console.error('Database insert error:', insertError);
      return res.status(500).json({ error: insertError.message });
    }

    if (!data || !Array.isArray(data) || data.length === 0) {
      console.error('Insert returned no data');
      return res.status(500).json({ error: 'Failed to insert dataset metadata' });
    }

    res.json({ message: 'Dataset uploaded successfully', dataset: data[0] });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: error.message || 'Upload failed' });
  }
});

// Fetch user's datasets metadata
router.get('/', authenticate, async (req, res) => {
  try {
    const userToken = req.headers.authorization?.split(' ')[1];
    if (!userToken) return res.status(401).json({ error: 'Authorization token missing' });

    const supabaseUser = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY, 
      { global: { headers: { Authorization: `Bearer ${userToken}` } } }
    );

    const userId = req.user.id;
    const { data, error } = await supabaseUser
      .from('datasets')
      .select('*')
      .eq('user_id', userId)
      .order('uploaded_at', { ascending: false });

    if (error) {
      console.error('Fetch datasets error:', error);
      return res.status(500).json({ error: error.message });
    }
    res.json(data);
  } catch (error) {
    console.error('Fetch error:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch datasets' });
  }
});

// Download dataset file
router.get('/download/:id', authenticate, async (req, res) => {
  try {
    const userToken = req.headers.authorization?.split(' ')[1];
    if (!userToken) return res.status(401).json({ error: 'Authorization token missing' });

    const supabaseUser = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY, 
      { global: { headers: { Authorization: `Bearer ${userToken}` } } }
    );

    const userId = req.user.id;
    const datasetId = req.params.id;

    const { data: dataset, error: fetchError } = await supabaseUser
      .from('datasets')
      .select('storage_path, filename')
      .eq('user_id', userId)
      .eq('id', datasetId)
      .single();

    if (fetchError) throw fetchError;

    const { data, error } = await supabaseUser.storage
      .from('datasets')
      .download(dataset.storage_path);

    if (error) throw error;

    res.setHeader('Content-Disposition', `attachment; filename=${dataset.filename}`);
    data.body.pipe(res);
  } catch (error) {
    console.error('Download error:', error);
    res.status(500).json({ error: error.message || 'Failed to download dataset' });
  }
});

// Delete dataset and its file
router.delete('/:id', authenticate, async (req, res) => {
  try {
    const datasetId = req.params.id;
    const userToken = req.headers.authorization?.split(' ')[1];
    if (!userToken) return res.status(401).json({ error: 'Authorization token missing' });

    const supabaseUser = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY, 
      { global: { headers: { Authorization: `Bearer ${userToken}` } } }
    );

    const userId = req.user.id;

    const { data: dataset, error: selectError } = await supabaseUser
      .from('datasets')
      .select('storage_path')
      .eq('id', datasetId)
      .eq('user_id', userId)
      .single();

    if (selectError) {
      console.error('Dataset select error:', selectError);
      return res.status(404).json({ error: 'Dataset not found or access denied' });
    }

    const { error: storageError } = await supabaseUser.storage
      .from('datasets')
      .remove([dataset.storage_path]);

    if (storageError) {
      console.error('Storage delete error:', storageError);
      return res.status(500).json({ error: storageError.message });
    }

    const { error: deleteError } = await supabaseUser
      .from('datasets')
      .delete()
      .eq('id', datasetId)
      .eq('user_id', userId);

    if (deleteError) {
      console.error('Database delete error:', deleteError);
      return res.status(500).json({ error: deleteError.message });
    }

    res.json({ message: 'Dataset deleted successfully' });
  } catch (error) {
    console.error('Delete error:', error);
    res.status(500).json({ error: error.message || 'Failed to delete dataset' });
  }
});

// Preview first 10 rows of dataset file
router.get('/preview/:id', authenticate, async (req, res) => {
  try {
    const userToken = req.headers.authorization?.split(' ')[1];
    if (!userToken) return res.status(401).json({ error: 'Authorization token missing' });

    const supabaseUser = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY,
      { global: { headers: { Authorization: `Bearer ${userToken}` } } }
    );

    const userId = req.user.id;
    const datasetId = req.params.id;

    const { data: dataset, error: fetchError } = await supabaseUser
      .from('datasets')
      .select('storage_path')
      .eq('user_id', userId)
      .eq('id', datasetId)
      .single();

    if (fetchError) throw fetchError;

    const { data: fileData, error: downloadError } = await supabaseUser.storage
      .from('datasets')
      .download(dataset.storage_path);

    if (downloadError) throw downloadError;

    const rows = [];
    const stream = Readable.from(fileData);

    stream
      .pipe(csvParser())
      .on('data', (row) => {
        if (rows.length < 10) rows.push(row);
      })
      .on('end', () => {
        res.json({ preview: rows });
      })
      .on('error', (err) => {
        console.error('CSV parse error:', err);
        res.status(500).json({ error: 'Failed to parse CSV preview' });
      });
  } catch (error) {
    console.error('Preview error:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch preview' });
  }
});

// New endpoint to get the dataset count
router.get('/count', authenticate, async (req, res) => {
  try {
    const userToken = req.headers.authorization?.split(' ')[1];
    if (!userToken) return res.status(401).json({ error: 'Authorization token missing' });
    const supabaseUser = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY, 
      { global: { headers: { Authorization: `Bearer ${userToken}` } } }
    );
    const userId = req.user.id;

    const { count, error } = await supabaseUser
      .from('datasets')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', userId);

    if (error) {
      console.error('Fetch dataset count error:', error);
      return res.status(500).json({ error: error.message });
    }
    res.json({ count });
  } catch (error) {
    console.error('Count error:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch dataset count' });
  }
});

export default router;
