import express from "express";
import cors from "cors";
import multer from "multer";
import pdfParse from "pdf-parse-fork";
import OpenAI from "openai";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import { dirname } from "path";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());

// Multer setup
const upload = multer({ storage: multer.memoryStorage() });

// OpenAI (via OpenRouter)
const openai = new OpenAI({
  baseURL: "https://openrouter.ai/api/v1",
  apiKey: process.env.OPENAI_API_KEY,
});

// In-memory storage
let paperContext = {
  filename: "",
  chunks: [],
  embeddings: [],
};

// Embedding cache
const embeddingCache = new Map();

// ----------- UTILS -----------

// Chunk text
const chunkText = (text, chunkSize = 800) => {
  if (!text) return [];
  const normalized = text.replace(/\s+/g, " ").trim();
  const chunks = [];

  for (let i = 0; i < normalized.length; i += chunkSize) {
    const chunk = normalized.slice(i, i + chunkSize);
    if (chunk.length > 50) chunks.push(chunk); // skip tiny chunks
  }

  return chunks;
};

// Get embedding
const getEmbedding = async (text) => {
  if (!text) return null;
  if (embeddingCache.has(text)) return embeddingCache.get(text);

  const response = await openai.embeddings.create({
    model: "text-embedding-3-small",
    input: text,
  });

  const embedding = response.data?.[0]?.embedding || null;

  if (embedding) {
    embeddingCache.set(text, embedding);
  }

  return embedding;
};

// Cosine similarity
const cosineSimilarity = (a, b) => {
  if (!a || !b || a.length !== b.length) return -1;

  let dot = 0,
    normA = 0,
    normB = 0;

  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? -1 : dot / denom;
};

// Retrieve relevant chunks (RAG core)
const getRelevantChunks = async (question, topK = 4) => {
  if (!question || !paperContext.embeddings.length) return [];

  const MIN_SCORE = 0.3;

  const queryEmbedding = await getEmbedding(question);
  if (!queryEmbedding) return [];

  const scored = paperContext.embeddings
    .map((item) => ({
      ...item,
      score: cosineSimilarity(queryEmbedding, item.embedding),
    }))
    .filter((item) => item.score > MIN_SCORE)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  return scored;
};

// ----------- ROUTES -----------

// Upload + Summarize
app.post("/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    console.log("Processing PDF:", req.file.originalname);

    const pdfData = await pdfParse(req.file.buffer);
    const extractedText = pdfData.text;

    // Chunking
    const chunks = chunkText(extractedText);
    console.log(`Chunks created: ${chunks.length}`);

    const chunkObjects = chunks.map((chunk, index) => ({
      id: index + 1,
      text: chunk,
      length: chunk.length,
    }));

    // Embeddings (parallel)
    const embeddings = await Promise.all(
      chunkObjects.map(async (item) => {
        const embedding = await getEmbedding(item.text);
        return embedding
          ? {
              id: item.id,
              chunk: item.text,
              embedding,
              length: item.length,
            }
          : null;
      })
    );

    const validEmbeddings = embeddings.filter(Boolean);

    if (!validEmbeddings.length) {
      return res.status(500).json({
        error: "Failed to generate embeddings",
      });
    }

    console.log(`Embeddings stored: ${validEmbeddings.length}`);

    paperContext = {
      filename: req.file.originalname,
      chunks: chunkObjects,
      embeddings: validEmbeddings,
    };

    // Summarization prompt
    const prompt = `You are a research paper summarization assistant.

Provide:
1. Title (start with TITLE:)
2. Summary (2-3 paragraphs)
3. 5 key points
4. Section-wise breakdown (Intro, Methods, Results, Conclusion)

Paper:
${extractedText.substring(0, 12000)}`;

    const completion = await openai.chat.completions.create({
      model: "openai/gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: "You are an expert research paper analyst.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.7,
      max_tokens: 2000,
    });

    const summary = completion.choices[0].message.content;

    res.json({
      success: true,
      filename: req.file.originalname,
      summary,
      textLength: extractedText.length,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "PDF processing failed" });
  }
});

// Q&A (RAG)
app.post("/qa", async (req, res) => {
  try {
    const { question } = req.body;

    if (!question) {
      return res.status(400).json({ error: "No question provided" });
    }

    if (!paperContext.embeddings.length) {
      return res.status(400).json({
        error: "Upload a paper first",
      });
    }

    console.log("Question:", question);

    const relevantChunks = await getRelevantChunks(question);

    if (!relevantChunks.length) {
      console.warn("No strong matches found, using fallback");
    }

    const contextBlock = relevantChunks
      .map((c) => `[Chunk ${c.id}] ${c.chunk}`)
      .join("\n\n");

    const prompt = `
You are a research assistant.

Answer ONLY using the provided context.
If not found, say: "Not found in paper".

Context:
${contextBlock}

Question: ${question}
`;

    const completion = await openai.chat.completions.create({
      model: "openai/gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: "Answer accurately using context.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.5,
      max_tokens: 500,
    });

    const answer = completion.choices[0].message.content;

    res.json({
      success: true,
      question,
      answer,
      chunksUsed: relevantChunks.map((c) => ({
        id: c.id,
        score: c.score,
      })),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Q&A failed" });
  }
});

// Health
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    paperLoaded: !!paperContext.embeddings.length,
    filename: paperContext.filename,
    totalChunks: paperContext.chunks.length,
    totalEmbeddings: paperContext.embeddings.length,
  });
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});