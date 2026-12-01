# Extending the Deployed Railway Advanced RAG Service for Role-Based Retrieval

MediAI's Express server (`POST /api/ai/chat`) now resolves each authenticated user's verified role from Supabase Auth + `public.app_users` and forwards the exact authorized categories to the existing Railway Advanced RAG API:

```json
{
  "question": "What are the post-op discharge guidelines?",
  "session_id": "mediai-...",
  "role": "patient",
  "allowed_categories": ["patients", "common"]
}
```

## 1. Extend `ChatRequest` & Vector Retriever in Railway FastAPI

Update `ChatRequest` to accept optional `role` and `allowed_categories`, defaulting safely to `["common"]` if omitted:

```python
from typing import List, Optional
from pydantic import BaseModel, Field

VALID_CATEGORIES = {"patients", "doctors", "staff", "common"}

class ChatRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=8000)
    session_id: str = Field(..., min_length=1, max_length=128)
    role: Optional[str] = "guest"
    allowed_categories: Optional[List[str]] = None
```

Inside your Supabase `pgvector` retriever, call the SQL RPC `public.match_rag_documents` created by `supabase/migrations/20261130000000_role_based_rag_knowledge_base.sql` so unauthorized categories are filtered out **before** returning chunks to Groq:

```python
categories = [
    c.lower() for c in (request.allowed_categories or ["common"])
    if c.lower() in VALID_CATEGORIES
] or ["common"]

query_embedding = embeddings_model.embed_query(request.question)
res = supabase.rpc(
    "match_rag_documents",
    {
        "query_embedding": query_embedding,
        "allowed_categories": categories,
        "match_count": 6,
        "match_threshold": 0.2,
    },
).execute()
```

## 2. Optional: Expose `POST /api/rag/embed` to Reuse Railway's Exact Embedding Model

When MediAI's Admin dashboard uploads a PDF or DOCX document, MediAI's server calls `POST /api/rag/embed` (authenticated with `Authorization: Bearer <RAG_API_KEY>`) so stored chunk embeddings match Railway's query embedding dimensions identically:

```python
class EmbedRequest(BaseModel):
    texts: List[str] = Field(..., min_length=1, max_length=200)

@app.post("/api/rag/embed", dependencies=[Depends(verify_api_key)])
async def embed_texts(payload: EmbedRequest):
    vectors = embeddings_model.embed_documents(payload.texts)
    return {
        "embeddings": vectors,
        "model": getattr(embeddings_model, "model_name", "railway-rag-embedding"),
    }
```
