// src/routes/eda.js
import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { authenticate } from '../middlewares/auth.js';
import csvParser from 'csv-parser';
import { Readable } from 'stream';

const router = express.Router();

/**
 * Extended EDA endpoint with:
 * - streaming CSV parse + preview
 * - numeric stats, quartiles, IQR, histograms, boxplot
 * - skewness & kurtosis
 * - outlier rules (IQR, Z-score)
 * - Pearson / Spearman / Kendall correlations
 * - VIF (Variance Inflation Factor)
 * - Missing-data deep dive (per column %, rows >50% missing, top patterns)
 * - Target-aware analysis and feature importance approximations
 *
 * Notes:
 * - For heavy computations (Kendall, VIF matrix inversion), we limit work on large datasets.
 * - Tweak constants: MAX_ROWS_FOR_KENDALL, MAX_NUMERIC_COLS_FOR_VIF as needed.
 */

// ----------------------- Helpers -----------------------

const isNumeric = (val) => {
  if (val === null || val === undefined) return false;
  if (typeof val === 'number') return Number.isFinite(val);
  const s = String(val).trim();
  if (s === '') return false;
  const n = Number(s);
  return Number.isFinite(n);
};

async function blobToNodeReadable(blob) {
  if (typeof Readable.fromWeb === 'function' && typeof blob.stream === 'function') {
    return Readable.fromWeb(blob.stream());
  }
  const ab = await blob.arrayBuffer();
  return Readable.from(Buffer.from(ab));
}

function mean(arr) {
  if (!arr?.length) return null;
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

function variance(arr, isSample = false) {
  if (!arr?.length) return null;
  const m = mean(arr);
  const sq = arr.reduce((s, v) => s + Math.pow(v - m, 2), 0);
  return sq / (arr.length - (isSample ? 1 : 0)) || 0;
}

function stdDev(arr, isSample = false) {
  const v = variance(arr, isSample);
  return v === null ? null : Math.sqrt(v);
}

function median(arr) {
  if (!arr?.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

function mode(arr) {
  if (!arr?.length) return null;
  const freq = {};
  let max = 0, val = null;
  arr.forEach(v => {
    freq[v] = (freq[v] || 0) + 1;
    if (freq[v] > max) {
      max = freq[v];
      val = v;
    }
  });
  return val;
}

function quartiles(arr) {
  if (!arr?.length) return { q1: null, q2: null, q3: null };
  const s = [...arr].sort((a, b) => a - b);
  const q2 = median(s);
  const halfway = Math.floor(s.length / 2);
  const lower = s.slice(0, halfway);
  const upper = s.length % 2 === 0 ? s.slice(halfway) : s.slice(halfway + 1);
  const q1 = median(lower);
  const q3 = median(upper);
  return { q1, q2, q3 };
}

function skewness(arr) {
  if (!arr?.length) return null;
  const m = mean(arr);
  const sd = stdDev(arr, false) || 0;
  if (sd === 0) return 0;
  const n = arr.length;
  const num = arr.reduce((s, v) => s + Math.pow(v - m, 3), 0) / n;
  return +(num / Math.pow(sd, 3)).toFixed(6);
}

function kurtosisExcess(arr) {
  if (!arr?.length) return null;
  const m = mean(arr);
  const sd = stdDev(arr, false) || 0;
  if (sd === 0) return -3;
  const n = arr.length;
  const num = arr.reduce((s, v) => s + Math.pow(v - m, 4), 0) / n;
  return +(num / Math.pow(sd, 4) - 3).toFixed(6);
}

function buildHistogram(values, maxBins = 20) {
  if (!values?.length) return { labels: [], bins: [] };
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) {
    return { labels: [`${min}`], bins: [values.length] };
  }
  const uniqueCount = new Set(values).size;
  const binCount = Math.max(1, Math.min(maxBins, uniqueCount || maxBins));
  const binSize = (max - min) / binCount || 1;
  const bins = Array(binCount).fill(0);
  const labels = [];
  for (let i = 0; i < binCount; i++) {
    const l = (min + i * binSize).toFixed(2);
    const u = (min + (i + 1) * binSize).toFixed(2);
    labels.push(`${l} - ${u}`);
  }
  for (const v of values) {
    let idx = Math.floor((v - min) / binSize);
    if (idx >= binCount) idx = binCount - 1;
    if (idx < 0) idx = 0;
    bins[idx]++;
  }
  return { labels, bins };
}

function boxplotStats(values) {
  if (!values?.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const { q1, q2, q3 } = quartiles(sorted);
  const iqr = q3 - q1;
  const lowerWhisker = q1 - 1.5 * iqr;
  const upperWhisker = q3 + 1.5 * iqr;
  const outliers = sorted.filter(v => v < lowerWhisker || v > upperWhisker);
  return {
    min: sorted[0],
    q1,
    median: q2,
    q3,
    max: sorted[sorted.length - 1],
    iqr,
    lowerWhisker,
    upperWhisker,
    outliersCount: outliers.length,
    outliersSample: outliers.slice(0, 20),
  };
}

function topNWithOthers(arr, topN = 10) {
  const counts = {};
  arr.forEach(v => counts[v] = (counts[v] || 0) + 1);
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const top = sorted.slice(0, topN);
  const othersCount = sorted.slice(topN).reduce((s, x) => s + x[1], 0);
  return {
    top: top.map(([v, c]) => ({ value: v, count: c })),
    othersCount,
    unique: sorted.length,
  };
}

function zscoreOutliers(values, threshold = 3) {
  if (!values?.length) return { count: 0, sample: [] };
  const m = mean(values);
  const sd = stdDev(values, false) || 1;
  const out = [];
  for (const v of values) {
    const z = Math.abs((v - m) / sd);
    if (z > threshold) out.push({ value: v, z: +z.toFixed(3) });
  }
  return { count: out.length, sample: out.slice(0, 50) };
}

// Spearman: rank transform then Pearson
function rankArray(arr) {
  const indexed = arr.map((v, i) => ({ v, i }));
  indexed.sort((a, b) => a.v - b.v);
  const ranks = Array(arr.length);
  let r = 0;
  while (r < indexed.length) {
    let j = r;
    // handle ties: average rank
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[r].v) j++;
    const avgRank = (r + j) / 2 + 1; // ranks 1..n
    for (let k = r; k <= j; k++) ranks[indexed[k].i] = avgRank;
    r = j + 1;
  }
  return ranks;
}

function pearsonFromArrays(a, b) {
  if (!a?.length || !b?.length) return 0;
  const n = Math.min(a.length, b.length);
  const aS = a.slice(0, n), bS = b.slice(0, n);
  const meanA = mean(aS), meanB = mean(bS);
  let num = 0, denomA = 0, denomB = 0;
  for (let i = 0; i < n; i++) {
    const da = aS[i] - meanA;
    const db = bS[i] - meanB;
    num += da * db;
    denomA += da * da;
    denomB += db * db;
  }
  const denom = Math.sqrt(denomA * denomB);
  return denom ? +(num / denom).toFixed(4) : 0;
}

// Kendall's tau (O(n^2)) — we limit usage on very large datasets
function kendallTau(a, b) {
  if (!a?.length || !b?.length) return 0;
  const n = Math.min(a.length, b.length);
  let concordant = 0, discordant = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const da = a[i] - a[j];
      const db = b[i] - b[j];
      const prod = da * db;
      if (prod > 0) concordant++;
      else if (prod < 0) discordant++;
      // ties ignored
    }
  }
  const denom = concordant + discordant;
  return denom ? +((concordant - discordant) / denom).toFixed(4) : 0;
}

// Pearson from rows (useful when rows have non-numeric in some columns)
function pearsonCorrelationFromRows(rows, colA, colB) {
  const valsA = [];
  const valsB = [];
  for (const r of rows) {
    const aRaw = r[colA];
    const bRaw = r[colB];
    if (isNumeric(aRaw) && isNumeric(bRaw)) {
      valsA.push(Number(aRaw));
      valsB.push(Number(bRaw));
    }
  }
  if (valsA.length < 2) return 0;
  return pearsonFromArrays(valsA, valsB);
}

// ---------- Linear algebra helpers for VIF (small matrices) ----------
function transpose(mat) {
  const r = mat.length, c = mat[0].length;
  const out = Array.from({ length: c }, () => Array(r).fill(0));
  for (let i = 0; i < r; i++) for (let j = 0; j < c; j++) out[j][i] = mat[i][j];
  return out;
}

function matMul(A, B) {
  const aR = A.length, aC = A[0].length, bR = B.length, bC = B[0].length;
  if (aC !== bR) throw new Error('matMul shape mismatch');
  const out = Array.from({ length: aR }, () => Array(bC).fill(0));
  for (let i = 0; i < aR; i++) {
    for (let j = 0; j < bC; j++) {
      let s = 0;
      for (let k = 0; k < aC; k++) s += A[i][k] * B[k][j];
      out[i][j] = s;
    }
  }
  return out;
}

function matInverse(A) {
  // Gauss-Jordan for NxN
  const n = A.length;
  const M = A.map(row => row.slice());
  const I = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let i = 0; i < n; i++) {
    // pivot
    let pivot = M[i][i];
    if (Math.abs(pivot) < 1e-12) {
      // try to swap with a lower row
      let swapped = false;
      for (let r = i + 1; r < n; r++) {
        if (Math.abs(M[r][i]) > 1e-12) {
          [M[i], M[r]] = [M[r], M[i]];
          [I[i], I[r]] = [I[r], I[i]];
          pivot = M[i][i];
          swapped = true;
          break;
        }
      }
      if (!swapped) throw new Error('Matrix not invertible');
    }
    // normalize row
    const invP = 1 / pivot;
    for (let j = 0; j < n; j++) { M[i][j] *= invP; I[i][j] *= invP; }
    // eliminate other rows
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const factor = M[r][i];
      if (factor === 0) continue;
      for (let c = 0; c < n; c++) { M[r][c] -= factor * M[i][c]; I[r][c] -= factor * I[i][c]; }
    }
  }
  return I;
}

// Solve linear regression via normal equations; returns R²
function linearRegressionR2(X, y) {
  // X: n x p (with intercept column included), y: n
  const n = X.length;
  if (!n || !X[0].length) return 0;
  const Xt = transpose(X); // p x n
  const XtX = matMul(Xt, X); // p x p
  let XtXinv;
  try {
    XtXinv = matInverse(XtX);
  } catch (e) {
    // singular; return 0
    return 0;
  }
  const Xty = matMul(Xt, y.map(v => [v])); // p x 1
  const beta = matMul(XtXinv, Xty); // p x 1
  // predictions
  const yhat = matMul(X, beta).map(r => r[0]);
  const sse = y.reduce((s, v, i) => s + Math.pow(v - yhat[i], 2), 0);
  const sst = y.reduce((s, v) => s + Math.pow(v - mean(y), 2), 0);
  const r2 = sst === 0 ? 0 : 1 - sse / sst;
  return r2;
}

// VIF computation: for each numeric variable regress it on other numeric variables
function computeVIF(numericDataByCol, numericCols, maxColsForVIF = 40) {
  // numericDataByCol: { colName: [values...] }
  // numericCols: array of column names
  // if too many columns, skip VIF calculation to avoid heavy inversion
  if (numericCols.length === 0) return {};
  if (numericCols.length > maxColsForVIF) {
    // fallback: return nulls and a suggestion
    const out = {};
    numericCols.forEach(c => out[c] = null);
    return { vif: out, skipped: true, reason: `Too many numeric cols (${numericCols.length}); VIF disabled` };
  }
  const n = numericDataByCol[numericCols[0]].length;
  // build matrix rows
  const Xfull = Array.from({ length: n }, (_, i) => numericCols.map(col => numericDataByCol[col][i]));
  const result = {};
  for (let i = 0; i < numericCols.length; i++) {
    const targetCol = numericCols[i];
    // build X of other columns with intercept
    const X = [];
    const y = [];
    for (let r = 0; r < n; r++) {
      const row = [1]; // intercept
      for (let j = 0; j < numericCols.length; j++) {
        if (j === i) continue;
        row.push(Xfull[r][j]);
      }
      X.push(row);
      y.push(Xfull[r][i]);
    }
    const r2 = linearRegressionR2(X, y); // may return 0 if singular
    const vif = r2 >= 1 ? Infinity : +(1 / (1 - r2)).toFixed(4);
    result[targetCol] = vif;
  }
  return { vif: result, skipped: false };
}

// ANOVA F-statistic (between-group variance / within-group variance) for numeric feature vs categorical target
function anovaFstat(values, groups) {
  // values: numeric array, groups: array of group labels (same length)
  const n = values.length;
  if (!n) return 0;
  // group by label
  const groupsMap = {};
  for (let i = 0; i < n; i++) {
    const g = groups[i];
    if (!groupsMap[g]) groupsMap[g] = [];
    const v = Number(values[i]);
    if (!Number.isFinite(v)) continue;
    groupsMap[g].push(v);
  }
  const K = Object.keys(groupsMap).length;
  if (K < 2) return 0;
  const grandMean = mean(values.filter(v => Number.isFinite(v)));
  let ssBetween = 0, ssWithin = 0, dfBetween = K - 1;
  for (const g of Object.keys(groupsMap)) {
    const arr = groupsMap[g];
    const ni = arr.length;
    if (ni === 0) continue;
    const m = mean(arr);
    ssBetween += ni * Math.pow(m - grandMean, 2);
    ssWithin += arr.reduce((s, v) => s + Math.pow(v - m, 2), 0);
  }
  const msBetween = ssBetween / dfBetween;
  const msWithin = ssWithin / (n - K) || 1e-9;
  return msWithin === 0 ? 0 : +(msBetween / msWithin).toFixed(6);
}

// ---------------------- Route ----------------------

// Practical caps (tweakable)
const MAX_ROWS_FOR_KENDALL = 3000; // kendall O(n^2) cap
const MAX_ROWS_FOR_PAIRWISE = 20000; // cap for pairwise correlations memory/time
const MAX_NUMERIC_COLS_FOR_VIF = 40; // cap for VIF matrix inversion

router.get('/:id', authenticate, async (req, res) => {
  try {
    const userToken = req.headers.authorization?.split(' ')[1];
    if (!userToken) {
      return res.status(401).json({ error: 'Authorization token missing' });
    }

    const supabaseUser = createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY,
      { global: { headers: { Authorization: `Bearer ${userToken}` } } }
    );

    const userId = req.user.id;
    const datasetId = req.params.id;

    // fetch metadata
    const { data: dataset, error: fetchError } = await supabaseUser
      .from('datasets')
      .select('storage_path, filename')
      .eq('user_id', userId)
      .eq('id', datasetId)
      .single();

    if (fetchError || !dataset) {
      console.error('Backend: Dataset fetch error from DB:', fetchError);
      return res.status(404).json({ error: 'Dataset not found or access denied' });
    }

    // download
    const { data: fileData, error: downloadError } = await supabaseUser.storage
      .from('datasets')
      .download(dataset.storage_path);

    if (downloadError || !fileData) {
      console.error('Backend: Supabase download error:', downloadError);
      return res.status(500).json({ error: 'Failed to download dataset file from storage' });
    }

    const nodeStream = await blobToNodeReadable(fileData);

    // parse
    const previewRows = [];
    const rows = [];
    let headers = [];
    const columnData = {};
    let totalMissing = 0;
    let totalCells = 0;
    const previewLimit = 10;

    await new Promise((resolve, reject) => {
      nodeStream
        .pipe(csvParser())
        .on('headers', (h) => {
          headers = h;
          headers.forEach(col => {
            columnData[col] = {
              isNumeric: true,
              missing: 0,
              values: [], // will contain numbers for numeric or strings for categorical
              uniqueValues: new Set(),
            };
          });
        })
        .on('data', (row) => {
          // store row
          rows.push(row);
          if (previewRows.length < previewLimit) previewRows.push(row);
          totalCells += headers.length;

          headers.forEach(col => {
            const raw = row[col];
            const str = raw === null || raw === undefined ? '' : String(raw).trim();
            const missing = str === '' || ['n/a', 'na', 'null', 'none'].includes(str.toLowerCase());
            if (missing) {
              columnData[col].missing += 1;
              totalMissing++;
              return;
            }
            columnData[col].uniqueValues.add(str);
            if (isNumeric(str)) {
              columnData[col].values.push(Number(str));
            } else {
              columnData[col].isNumeric = false;
              columnData[col].values.push(str);
            }
          });
        })
        .on('end', () => resolve())
        .on('error', (err) => reject(err));
    });

    if (!headers.length) {
      return res.status(400).json({ error: 'Empty or invalid CSV (no headers detected)' });
    }

    const totalRows = rows.length;
    const missingPct = totalCells ? +((totalMissing / totalCells) * 100).toFixed(2) : 0;

    // summary & schema
    const summary = {
      name: dataset.filename,
      rows: totalRows,
      columns: headers.length,
      missingCells: totalMissing,
      missingPercent: `${missingPct}%`,
    };

    const schema = headers.map(col => ({
      name: col,
      type: columnData[col].isNumeric ? 'numeric' : 'categorical',
      unique: columnData[col].uniqueValues.size,
      missing: columnData[col].missing,
      missingPct: totalRows > 0 ? +((columnData[col].missing / totalRows) * 100).toFixed(2) : 0,
    }));

    // containers
    const stats = {};
    const categorical = {};
    const histograms = {};
    const boxplots = {};
    const outliersByIQR = {};
    const outliersByZ = {};
    const missingDataSummary = [];
    const correlations = { pearson: {}, spearman: {}, kendall: {}, pairs: [] };

    // identify numeric columns and prepare numeric column map for VIF
    const numericCols = headers.filter(h => columnData[h].isNumeric);
    const numericDataByCol = {}; // names -> array aligned by rows (with NaNs filtered? we'll keep aligned arrays where non-numeric -> NaN)
    numericCols.forEach(col => {
      // build aligned numeric array from rows (keep only finite numbers)
      numericDataByCol[col] = columnData[col].values.slice(); // already collected numbers (no NaNs)
    });

    // compute pairwise Pearson using pearsonFromArrays on collected numeric arrays
    // We'll compute matrices for pearson & spearman. Kendall optionally (costly).
    // For pearson & spearman: use arrays of equal length — our collected arrays for each numeric column are aligned by observation order
    // but if some rows had missing values, lengths might differ; to be more robust, compute pearson from rows using pearsonCorrelationFromRows
    // but for speed use collected arrays when possible

    // Build arrays from rows for numeric columns to ensure alignment across columns (we'll pick only rows where both are numeric)
    // For pairwise we use pearsonCorrelationFromRows
    // Spearman: rank transform aligned numeric arrays (using the same filtered row set)

    // Precompute per-column numeric arrays aligned with original rows (place null for missing)
    const alignedNumeric = {}; // col -> array length totalRows with numbers or null
    headers.forEach(col => {
      const arr = [];
      for (let i = 0; i < totalRows; i++) {
        const raw = rows[i][col];
        if (isNumeric(raw)) arr.push(Number(raw));
        else arr.push(null);
      }
      if (columnData[col].isNumeric) alignedNumeric[col] = arr;
    });

    // Compute corrs
    const computePearsonSpearmanKendall = () => {
      // pearson & spearman (spearman uses ranks over the filtered rows where both numeric)
      numericCols.forEach(a => {
        correlations.pearson[a] = correlations.pearson[a] || {};
        correlations.spearman[a] = correlations.spearman[a] || {};
        correlations.kendall[a] = correlations.kendall[a] || {};
      });

      for (let i = 0; i < numericCols.length; i++) {
        const a = numericCols[i];
        for (let j = 0; j < numericCols.length; j++) {
          const b = numericCols[j];
          if (i === j) {
            correlations.pearson[a][b] = 1;
            correlations.spearman[a][b] = 1;
            correlations.kendall[a][b] = 1;
            continue;
          }
          // get aligned pairs where both present
          const valsA = [];
          const valsB = [];
          for (let r = 0; r < totalRows; r++) {
            const va = alignedNumeric[a][r];
            const vb = alignedNumeric[b][r];
            if (va === null || vb === null) continue;
            valsA.push(va);
            valsB.push(vb);
          }
          let pear = 0, spear = 0, kend = 0;
          if (valsA.length >= 2) {
            pear = pearsonFromArrays(valsA, valsB);
            // spearman via ranks
            const rA = rankArray(valsA);
            const rB = rankArray(valsB);
            spear = pearsonFromArrays(rA, rB);
            // kendall — only if not too large
            if (valsA.length <= MAX_ROWS_FOR_KENDALL) {
              kend = kendallTau(valsA, valsB);
            } else {
              kend = null; // indicate skipped due to size
            }
          } else {
            pear = 0; spear = 0; kend = 0;
          }
          correlations.pearson[a][b] = pear;
          correlations.spearman[a][b] = spear;
          correlations.kendall[a][b] = kend;
          if (i < j) {
            correlations.pairs.push({ x: a, y: b, pearson: pear, spearman: spear, kendall: kend });
          }
        }
      }
    };

    computePearsonSpearmanKendall();

    // per-column analytics and histograms
    for (const col of headers) {
      const colObj = columnData[col];
      const missing = colObj.missing;
      const missingPctCol = totalRows ? +((missing / totalRows) * 100).toFixed(2) : 0;
      missingDataSummary.push({ column: col, missing, missingPct: `${missingPctCol}%` });

      if (colObj.isNumeric) {
        const vals = colObj.values.filter(v => Number.isFinite(v)).map(Number);
        if (!vals.length) {
          stats[col] = null;
          histograms[col] = { labels: [], bins: [] };
          boxplots[col] = null;
          outliersByIQR[col] = { count: 0, sample: [] };
          outliersByZ[col] = { count: 0, sample: [] };
          continue;
        }
        const sMin = Math.min(...vals);
        const sMax = Math.max(...vals);
        const sMean = +mean(vals).toFixed(4);
        const sMedian = +median(vals).toFixed(4);
        const sMode = mode(vals);
        const sRange = +(sMax - sMin).toFixed(4);
        const sVar = +variance(vals, false).toFixed(4);
        const sStd = +stdDev(vals, false).toFixed(4);
        const { q1, q2, q3 } = quartiles(vals);
        const sIQR = +(q3 - q1).toFixed(4);
        const sSkew = skewness(vals);
        const sKurt = kurtosisExcess(vals);

        stats[col] = {
          min: sMin,
          max: sMax,
          mean: sMean,
          median: sMedian,
          mode: sMode,
          range: sRange,
          variance: sVar,
          std: sStd,
          q1, q2, q3,
          iqr: sIQR,
          skewness: sSkew,
          kurtosisExcess: sKurt,
          count: vals.length,
          unique: new Set(vals).size,
        };

        boxplots[col] = boxplotStats(vals);
        const { labels, bins } = buildHistogram(vals, 20);
        histograms[col] = { labels, bins };

        const lower = boxplots[col]?.lowerWhisker ?? null;
        const upper = boxplots[col]?.upperWhisker ?? null;
        let outIQRCount = 0;
        const outIQRSample = [];
        if (lower !== null && upper !== null) {
          for (const v of vals) {
            if (v < lower || v > upper) {
              outIQRCount++;
              if (outIQRSample.length < 50) outIQRSample.push(v);
            }
          }
        }
        outliersByIQR[col] = { count: outIQRCount, sample: outIQRSample };
        outliersByZ[col] = zscoreOutliers(vals, 3);
      } else {
        // categorical
        const vals = colObj.values.map(v => String(v));
        const top = topNWithOthers(vals, 10);
        categorical[col] = {
          top,
          unique: top.unique,
          totalCount: vals.length,
        };
        const pieLabels = top.top.map(x => x.value);
        const pieData = top.top.map(x => x.count);
        if (top.othersCount > 0) {
          pieLabels.push('Others');
          pieData.push(top.othersCount);
        }
        histograms[col] = { labels: pieLabels, bins: pieData };
      }
    }

    // Missing patterns: rows with >50% missing, and top missing patterns
    const rowsMissingInfo = []; // { index, missingCount, missingPct }
    const patternCounts = {};
    for (let i = 0; i < totalRows; i++) {
      let missingCountRow = 0;
      const missingPattern = [];
      for (const col of headers) {
        const raw = rows[i][col];
        const str = raw === null || raw === undefined ? '' : String(raw).trim();
        const missing = str === '' || ['n/a','na','null','none'].includes(str.toLowerCase());
        if (missing) {
          missingCountRow++;
          missingPattern.push(col);
        }
      }
      const pct = totalRows ? +(missingCountRow / headers.length * 100).toFixed(2) : 0;
      if (missingCountRow > 0) {
        rowsMissingInfo.push({ index: i, missingCount: missingCountRow, missingPct: `${pct}%` });
      }
      // record pattern key of columns missing (limit stored pattern length)
      const key = missingPattern.slice(0, 20).join('|') || '_none';
      patternCounts[key] = (patternCounts[key] || 0) + 1;
    }
    const rowsWithManyMissing = rowsMissingInfo.filter(r => parseFloat(r.missingPct) > 50);

    const topPatterns = Object.entries(patternCounts)
      .sort((a,b) => b[1] - a[1])
      .slice(0, 20)
      .map(([pattern, count]) => ({ pattern: pattern === '_none' ? 'none' : pattern, count }));

    // VIF
    const vifResult = computeVIF(numericDataByCol, numericCols, MAX_NUMERIC_COLS_FOR_VIF);

    // Target detection heuristics
    // prefer columns named "target" or "label" then first categorical with small unique count
    let detectedTarget = null;
    const lowerNames = headers.map(h => h.toLowerCase());
    const targetIndex = lowerNames.findIndex(n => n === 'target' || n === 'label');
    if (targetIndex >= 0) detectedTarget = headers[targetIndex];
    if (!detectedTarget) {
      // prefer categorical with small unique classes (<=50)
      const catCandidates = schema.filter(s => s.type === 'categorical' && s.unique <= Math.max(50, totalRows * 0.2));
      if (catCandidates.length) detectedTarget = catCandidates[0].name;
    }
    // fallback: no target

    const targetAnalysis = {};
    const featureImportance = [];

    if (detectedTarget) {
      // numeric vs categorical target or numeric target detection
      const targetIsNumeric = columnData[detectedTarget].isNumeric;
      if (targetIsNumeric) {
        // compute correlations between target and numeric features
        const targetArr = alignedNumeric[detectedTarget] || [];
        const corrWithTarget = [];
        for (const col of numericCols) {
          if (col === detectedTarget) continue;
          const valsA = [], valsB = [];
          for (let i = 0; i < totalRows; i++) {
            const ta = targetArr[i];
            const vb = alignedNumeric[col][i];
            if (ta === null || vb === null) continue;
            valsA.push(ta);
            valsB.push(vb);
          }
          const corr = valsA.length >= 2 ? pearsonFromArrays(valsA, valsB) : 0;
          corrWithTarget.push({ feature: col, correlation: corr, absCorr: Math.abs(corr) });
        }
        corrWithTarget.sort((a,b) => b.absCorr - a.absCorr);
        // normalize absCorr into importance score 0..1
        const maxAbs = corrWithTarget.length ? corrWithTarget[0].absCorr || 1 : 1;
        corrWithTarget.forEach(c => {
          featureImportance.push({ feature: c.feature, score: +(c.absCorr / maxAbs).toFixed(4) });
        });
        targetAnalysis.type = 'numeric';
        targetAnalysis.correlationWithFeatures = corrWithTarget.slice(0, 50);
      } else {
        // categorical target: for each numeric feature compute group means and ANOVA F-statistic
        const groups = [];
        for (let i = 0; i < totalRows; i++) groups.push(String(rows[i][detectedTarget] ?? ''));
        const fstats = [];
        for (const col of numericCols) {
          const vals = alignedNumeric[col];
          if (!vals) continue;
          // align numeric values and group labels
          const numVals = [];
          const groupLabels = [];
          for (let i = 0; i < totalRows; i++) {
            const v = vals[i];
            const g = groups[i];
            if (v === null || g === null) continue;
            if (!Number.isFinite(v)) continue;
            numVals.push(v);
            groupLabels.push(g);
          }
          if (numVals.length < 2) {
            fstats.push({ feature: col, f: 0 });
            continue;
          }
          const f = anovaFstat(numVals, groupLabels);
          fstats.push({ feature: col, f });
        }
        fstats.sort((a,b) => b.f - a.f);
        const maxF = fstats.length ? fstats[0].f || 1 : 1;
        fstats.forEach(f => {
          featureImportance.push({ feature: f.feature, score: +(f.f / maxF).toFixed(4) });
        });
        targetAnalysis.type = 'categorical';
        targetAnalysis.groupStatsSample = fstats.slice(0, 50);
      }
      targetAnalysis.targetColumn = detectedTarget;
    }

    // Suggestions (simple heuristics)
    const suggestions = [];
    // highly correlated pairs
    const highlyCorrelated = [];
    for (const p of correlations.pairs) {
      if (Math.abs(p.pearson) >= 0.85) highlyCorrelated.push({ pair: [p.x, p.y], pearson: p.pearson });
    }
    if (highlyCorrelated.length) suggestions.push({
      type: 'multicollinearity',
      message: `Found ${highlyCorrelated.length} highly correlated numeric pairs (|r| >= 0.85). Consider removing or combining features.`,
      pairs: highlyCorrelated.slice(0, 10),
    });

    // VIF warnings
    if (vifResult && !vifResult.skipped) {
      const highVIF = Object.entries(vifResult.vif).filter(([k,v]) => v !== null && v > 10).map(([k,v]) => ({ feature: k, vif: v }));
      if (highVIF.length) suggestions.push({
        type: 'vif',
        message: `Features with high VIF (>10): ${highVIF.map(x=>x.feature).join(', ')}.`,
        features: highVIF,
      });
    } else if (vifResult && vifResult.skipped) {
      suggestions.push({ type: 'vif_skipped', message: vifResult.reason });
    }

    // missing columns
    const colsWithManyMissing = schema.filter(c => c.missingPct > 30).map(c => c.name);
    if (colsWithManyMissing.length) suggestions.push({
      type: 'missing',
      message: `Columns with >30% missing values: ${colsWithManyMissing.join(', ')}.`,
      columns: colsWithManyMissing,
    });

    // high cardinality in categorical columns
    const suspectHighCardinality = schema.filter(c => c.type === 'categorical' && c.unique > Math.max(50, totalRows * 0.2)).map(c => c.name);
    if (suspectHighCardinality.length) suggestions.push({
      type: 'high_cardinality',
      message: `Categorical columns with very high unique values (may be IDs): ${suspectHighCardinality.join(', ')}.`,
      columns: suspectHighCardinality,
    });

    // large dataset
    if (totalRows > 200000) suggestions.push({
      type: 'large_dataset',
      message: `Dataset has ${totalRows} rows. Consider sampling for interactive EDA.`,
    });

    // assemble payload
    const payload = {
      name: dataset.filename,
      summary,
      previewData: previewRows,
      schema,
      stats,
      categorical,
      histograms,
      boxplots,
      correlations, // { pearson, spearman, kendall, pairs }
      missingData: {
        perColumn: missingDataSummary,
        rowsWithManyMissing,
        topPatterns,
      },
      outliers: {
        byIQR: outliersByIQR,
        byZscore: outliersByZ,
      },
      vif: vifResult,
      targetAnalysis,
      featureImportance,
      suggestions,
    };

    return res.json(payload);
  } catch (error) {
    console.error('EDA error:', error);
    return res.status(500).json({ error: error.message || 'Failed to perform EDA' });
  }
});

export default router;
