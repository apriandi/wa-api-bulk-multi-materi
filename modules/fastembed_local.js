'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const MODEL_REPOSITORY = 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2';
const MODEL_REVISION = 'e8f8c211226b894fcb81acc59f3b34ba3efd5f42';
const MODEL_ID = MODEL_REPOSITORY;
const MODEL_FILE =
  process.arch === 'arm64' ? 'model_qint8_arm64.onnx' : 'model_quint8_avx2.onnx';
const MODEL_PATH = `onnx/${MODEL_FILE}`;
const MODEL_CACHE_DIR = path.join(
  process.env.LOCALAPPDATA || os.homedir(),
  'WA API Bulk Multi Materi',
  'models',
  'fastembed'
);
const MODEL_ASSETS = [
  'config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  MODEL_PATH
];

let modelPromise = null;
let inferenceQueue = Promise.resolve();
let modelLoaded = false;

function queueInference(operation) {
  const current = inferenceQueue.then(operation, operation);
  inferenceQueue = current.then(
    () => undefined,
    () => undefined
  );
  return current;
}

async function downloadModelAsset(assetPath) {
  const fileName = path.basename(assetPath);
  const destination = path.join(MODEL_CACHE_DIR, fileName);
  if (fs.existsSync(destination) && fs.statSync(destination).size > 0) return destination;
  if (fs.existsSync(destination)) fs.rmSync(destination, { force: true });

  const url = `https://huggingface.co/${MODEL_REPOSITORY}/resolve/${MODEL_REVISION}/${assetPath}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!response.ok || !response.body) {
    throw new Error(
      `Gagal mengunduh model FastEmbed (${response.status} ${response.statusText}): ${assetPath}`
    );
  }

  const partialPath = `${destination}.part`;
  try {
    await pipeline(
      Readable.fromWeb(response.body),
      fs.createWriteStream(partialPath)
    );
    if (fs.statSync(partialPath).size === 0) {
      throw new Error(`File model FastEmbed kosong: ${assetPath}`);
    }
    fs.renameSync(partialPath, destination);
    return destination;
  } catch (err) {
    fs.rmSync(partialPath, { force: true });
    throw err;
  }
}

async function ensureModelAssets() {
  fs.mkdirSync(MODEL_CACHE_DIR, { recursive: true });
  const modelFilePath = path.join(MODEL_CACHE_DIR, MODEL_FILE);
  if (!fs.existsSync(modelFilePath) || fs.statSync(modelFilePath).size === 0) {
    console.info(
      `[FASTEMBED] Mengunduh model embedding multilingual ke ${MODEL_CACHE_DIR}`
    );
  }

  for (const assetPath of MODEL_ASSETS) {
    await downloadModelAsset(assetPath);
  }
  return MODEL_CACHE_DIR;
}

async function initializeModel() {
  const modelDir = await ensureModelAssets();
  const { EmbeddingModel, FlagEmbedding, Pooling } = require('fastembed');
  const model = await FlagEmbedding.init({
    model: EmbeddingModel.CUSTOM,
    modelAbsoluteDirPath: modelDir,
    modelName: MODEL_FILE,
    pooling: Pooling.Mean,
    maxLength: 128,
    showDownloadProgress: false
  });
  modelLoaded = true;
  return model;
}

async function getModel() {
  if (!modelPromise) modelPromise = initializeModel();
  try {
    return await modelPromise;
  } catch (err) {
    modelPromise = null;
    throw err;
  }
}

async function createEmbedding(text) {
  return queueInference(async () => {
    const model = await getModel();
    const result = await model.embed([String(text || '').slice(0, 6000)], 1).next();
    const vector = result.value?.[0];
    return Array.isArray(vector) && vector.length && vector.every(Number.isFinite)
      ? vector
      : null;
  });
}

function getModelStatus() {
  const assetStatus = {};
  let complete = true;
  for (const assetPath of MODEL_ASSETS) {
    const fileName = path.basename(assetPath);
    const filePath = path.join(MODEL_CACHE_DIR, fileName);
    let sizeBytes = 0;
    let exists = false;
    try {
      exists = fs.existsSync(filePath);
      sizeBytes = exists ? fs.statSync(filePath).size : 0;
    } catch (_) {
      exists = false;
    }
    if (!exists || sizeBytes <= 0) complete = false;
    assetStatus[fileName] = { exists, sizeBytes };
  }
  return {
    modelId: MODEL_ID,
    cacheDir: MODEL_CACHE_DIR,
    modelFile: MODEL_FILE,
    assetsComplete: complete,
    modelLoaded,
    assets: assetStatus
  };
}

async function testEmbedding() {
  const startedAt = Date.now();
  const [first, second] = await Promise.all([
    createEmbedding('Tes Bahasa Indonesia: sertifikat elektronik'),
    createEmbedding('Pengujian lokal pencarian semantik perpajakan')
  ]);
  let similarity = 0;
  if (Array.isArray(first) && Array.isArray(second) && first.length === second.length) {
    let dot = 0;
    let firstNorm = 0;
    let secondNorm = 0;
    for (let i = 0; i < first.length; i++) {
      dot += first[i] * second[i];
      firstNorm += first[i] * first[i];
      secondNorm += second[i] * second[i];
    }
    similarity =
      firstNorm && secondNorm ? dot / (Math.sqrt(firstNorm) * Math.sqrt(secondNorm)) : 0;
  }
  return {
    ok: Array.isArray(first) && first.length > 0,
    modelId: MODEL_ID,
    modelLoaded,
    dimensions: Array.isArray(first) ? first.length : 0,
    inferenceMs: Date.now() - startedAt,
    cosineSimilarity: Number(similarity.toFixed(4)),
    cacheDir: MODEL_CACHE_DIR
  };
}

module.exports = {
  MODEL_ID,
  createEmbedding,
  getModelStatus,
  testEmbedding
};
