import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
dotenv.config();

import datasetRoutes from './routes/dataset.js';
import edaRoutes from './routes/eda.js';
import modelBuilderRoutes from './routes/modelBuilder.js';

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

// Simple root test route
app.get('/', (req, res) => {
  res.send('ML Studio Backend is running');
});

// Mount dataset routes under /api/datasets
app.use('/api/datasets', datasetRoutes);
app.use('/api/eda', edaRoutes);
app.use('/api/models',modelBuilderRoutes);

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
