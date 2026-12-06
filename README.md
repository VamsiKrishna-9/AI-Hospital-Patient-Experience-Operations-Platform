# MediAI — Hospital Patient Experience & Clinical Operations Platform

[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178c6.svg)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19.0-61dafb.svg)](https://react.dev/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-v4.3-38bdf8.svg)](https://tailwindcss.com/)
[![Express](https://img.shields.io/badge/Express-4.21-404d59.svg)](https://expressjs.com/)
[![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL_%2B_pgvector_%2B_Auth-3ecf8e.svg)](https://supabase.com/)
[![Railway RAG](https://img.shields.io/badge/Railway-Advanced_RAG_API-7c3aed.svg)](https://railway.app/)
[![Tests](https://img.shields.io/badge/Tests-89_Automated_Tests-success.svg)](https://nodejs.org/api/test.html)

**MediAI** is an intelligent, full-stack hospital patient experience and clinical operations platform. It unifies patient self-service access, conflict-free appointment scheduling, electronic health records (EHR), physician clinical workflows, nursing and ward operations, executive hospital analytics, **Admin-managed Role-Based RAG Knowledge Base**, and **four distinct role-specific AI chatbots** powered by a **Hybrid RAG + Live Supabase Silver Database** architecture.

---

## Table of Contents

1. [Project Overview & Objectives](#1-project-overview--objectives)
2. [Complete Technology Stack](#2-complete-technology-stack)
3. [System Architecture](#3-system-architecture)
4. [Bronze, Silver, Gold Medallion Data Architecture](#4-bronze-silver-gold-medallion-data-architecture)
5. [Supabase PostgreSQL Integration & Authentication](#5-supabase-postgresql-integration--authentication)
6. [JWT Authentication & Role-Based Access Control (RBAC)](#6-jwt-authentication--role-based-access-control-rbac)
7. [Four Role-Specific Operational Dashboards](#7-four-role-specific-operational-dashboards)
8. [Role-Specific AI Chatbots & Conversation Isolation](#8-role-specific-ai-chatbots--conversation-isolation)
9. [Advanced RAG Architecture (LangChain, FAISS, pgvector, Embeddings & Groq/Gemini)](#9-advanced-rag-architecture-langchain-faiss-pgvector-embeddings--groqgemini)
10. [Railway Advanced RAG API Integration](#10-railway-advanced-rag-api-integration)
11. [Hybrid RAG: Document Retrieval + Live Supabase Silver Queries](#11-hybrid-rag-document-retrieval--live-supabase-silver-queries)
12. [Admin Knowledge Base Document Management](#12-admin-knowledge-base-document-management)
13. [Database Tables & Relationships](#13-database-tables--relationships)
14. [API Endpoints](#14-api-endpoints)
15. [Installation & Environment Configuration](#15-installation--environment-configuration)
16. [Deployment Architecture](#16-deployment-architecture)
17. [Project Folder Structure](#17-project-folder-structure)
18. [Future Enhancements](#18-future-enhancements)
19. [License & Compliance Notice](#license--compliance-notice)

---

## 1. Project Overview & Objectives

MediAI bridges hospital enterprise datasets with modern cloud-native clinical web interfaces and role-isolated AI assistance.

### Core Objectives
1. **Patient Empowerment**: Provide patients with self-service appointment booking, clinical encounter history, diagnostic lab telemetry, prescription tracking, multi-dimensional care feedback, and a dedicated **Patient AI Assistant**.
2. **Clinical Operational Integrity**: Enforce conflict-free scheduling with PostgreSQL triggers and strict hospital timezone (`Asia/Kolkata`) slot validation, physician consult agendas, electronic lab sign-off, ward bed coordination, and staff-to-doctor shift assignments.
3. **Executive Hospital Intelligence**: Deliver a date-filtered Admin Command Center with live KPIs, department breakdowns, feedback sentiment analytics, workforce roster mapping, and an immutable role-governance audit ledger.
4. **Role-Isolated Hybrid AI**: Deliver four genuinely separate AI chatbot experiences (**Patient AI**, **Doctor AI**, **Staff AI**, **Admin AI**) backed by per-account isolated conversation histories, role-filtered RAG knowledge retrieval, and real-time Supabase Silver database counts.
5. **Enterprise Security & Governance**: Enforce server-side JWT verification, strict RBAC middleware, PostgreSQL Row-Level Security (RLS) across clinical, RAG, and conversation tables, concurrency-safe hospital ID allocation (`P`, `D`, `S` prefixes), and private storage for hospital documents.

---

## 2. Complete Technology Stack

| Layer | Technologies & Packages |
| :--- | :--- |
| **Frontend Framework** | React 19.0, TypeScript 7.0, Vite 8.3 |
| **Styling & Animation** | Tailwind CSS v4.3 (`@tailwindcss/vite`), Motion (`motion` v12.23), Lucide React (`lucide-react`) |
| **Backend Server** | Node.js (v22 LTS), Express 4.21, TSX (`tsx` v4.21) with integrated Vite dev middleware |
| **Database & Vector Store** | Supabase PostgreSQL 15+ with `pgvector` extension, Full-Text Search (`tsvector` GIN), PL/pgSQL RPCs & Triggers |
| **Authentication & Security** | Supabase Auth (`@supabase/supabase-js` v2.118), JWT Bearer Tokens, Google OAuth, `bcryptjs`, PostgreSQL RLS |
| **Document Storage & Parsing** | Supabase Private Storage (`rag-documents` bucket), `multer` (25 MB limit), `pdf-parse` v2 (PDF), `mammoth` (DOCX) |
| **Advanced RAG Microservice** | External Railway FastAPI service utilizing LangChain, FAISS / Supabase `pgvector`, `sentence-transformers/all-MiniLM-L6-v2` (384-dim embeddings), and Groq LLM |
| **Embedding & AI SDKs** | Railway `/api/rag/embed` (primary 384-dim embeddings), Google Gen AI SDK (`@google/genai` v2.4.0, optional Gemini `text-embedding-004` fallback) |
| **Testing & Quality** | Node.js Native Test Runner (`tsx --test`, 89 tests across 7 suites), TypeScript Compiler (`tsc --noEmit`) |

---

## 3. System Architecture

MediAI runs as a unified full-stack Vite + Express server (`server.ts` on port `3000`) acting as the secure authentication broker, clinical API gateway, hybrid AI router, and document ingestion pipeline between the React SPA, Supabase Cloud, and the external Railway Advanced RAG service.

```mermaid
flowchart TB
    subgraph Client["Client SPA (React 19 + Tailwind CSS v4 + Motion)"]
        AuthUI["Unified Login / Signup / Google OAuth"]
        PD["Patient Dashboard<br/>+ Patient AI Assistant"]
        DD["Doctor Dashboard<br/>+ Doctor AI Assistant"]
        SD["Staff Dashboard<br/>+ Staff AI Assistant"]
        AD["Admin Dashboard<br/>+ Admin AI Assistant<br/>+ KB Manager"]
    end

    subgraph Express["Express API Server (server.ts · Node.js + TSX · Port 3000)"]
        AuthMW["JWT Auth & RBAC Middleware<br/>(authenticateToken · require*Role)"]
        ClinicalAPI["Clinical, Booking, Ward &<br/>Admin Analytics Endpoints"]
        HybridRouter["Hybrid AI Router (POST /api/ai/chat)<br/>Intent Classifier · Live DB · RAG Proxy"]
        ConvStore["Conversation Ownership Store<br/>(/api/ai/conversations*)"]
        Ingest["Admin RAG Ingestion Pipeline<br/>(Multer · pdf-parse · mammoth · Chunking)"]
    end

    subgraph Supabase["Supabase Managed Cloud"]
        SupaAuth["Supabase Auth<br/>(auth.users · JWT · Google SSO)"]
        SupaDB["PostgreSQL 15+ & pgvector<br/>Silver Tables · app_users<br/>rag_documents · rag_document_chunks<br/>ai_conversations · ai_conversation_messages"]
        SupaStore["Private Storage Bucket<br/>(rag-documents)"]
    end

    subgraph Railway["Railway Advanced RAG Microservice (FastAPI)"]
        RagChat["POST /api/rag/chat<br/>LangChain · FAISS / pgvector · Groq LLM"]
        RagEmbed["POST /api/rag/embed<br/>all-MiniLM-L6-v2 (384-dim)"]
        RagSession["DELETE /api/rag/session/:id"]
    end

    Client -- "HTTPS / JSON + Bearer JWT" --> AuthMW
    AuthMW --> ClinicalAPI
    AuthMW --> HybridRouter
    AuthMW --> ConvStore
    AuthMW --> Ingest

    AuthMW -- "Token Verification" --> SupaAuth
    ClinicalAPI -- "Service-Role SQL" --> SupaDB
    ConvStore -- "Owner + Role Scoped SQL" --> SupaDB
    HybridRouter -- "Live Silver Queries + match_rag_documents" --> SupaDB
    Ingest -- "Upload PDF/DOCX" --> SupaStore
    Ingest -- "Persist Metadata & Chunks" --> SupaDB
    Ingest -- "Bearer RAG_API_KEY" --> RagEmbed
    HybridRouter -- "Bearer RAG_API_KEY<br/>(role + allowed_categories)" --> RagChat
    ConvStore -- "Cleanup Session" --> RagSession
    RagChat -- "match_rag_documents RPC" --> SupaDB
```

---

## 4. Bronze, Silver, Gold Medallion Data Architecture

MediAI follows the **Medallion Data Architecture** to separate raw historical ingestion schemas from operational clinical records and executive analytics.

```mermaid
flowchart LR
    subgraph Bronze["Bronze Layer (Enterprise Source Specification)"]
        B1["MySQL hospital_db<br/>9 Raw Bronze Tables:<br/>bronze_patients, bronze_doctors,<br/>bronze_staff, bronze_appointments,<br/>bronze_encounters, bronze_prescriptions,<br/>bronze_lab_results, bronze_feedback,<br/>bronze_staff_assignment"]
    end

    subgraph Silver["Silver Layer (Live Supabase PostgreSQL)"]
        S1["Identity & Governance:<br/>auth.users ↔ public.app_users"]
        S2["9 Canonical Silver Entities:<br/>silver_patients, silver_doctors,<br/>silver_staff, silver_appointments,<br/>silver_encounters, silver_prescriptions,<br/>silver_lab_results, silver_feedback,<br/>silver_staff_assignment"]
        S3["AI & Knowledge Layer:<br/>rag_documents, rag_document_chunks,<br/>ai_conversations, ai_conversation_messages"]
    end

    subgraph Gold["Gold Layer (Aggregated Analytics & Intelligence)"]
        G1["Live API Aggregations (Implemented):<br/>Date-Filtered Admin KPIs (Asia/Kolkata)<br/>Department Volume · Status Distribution<br/>7-Day Trends · Feedback Sentiment"]
        G2["Planned BI Views (Roadmap):<br/>gold_hospital_operations_kpis<br/>Power BI DirectQuery Integration"]
    end

    Bronze -- "Cleansing, Typing & Schema Alignment<br/>(mysql_hospital_db_read_only_inventory.sql)" --> Silver
    Silver -- "Server-Side Aggregations &<br/>Live Hybrid RAG Counts" --> Gold
```

### Layer Breakdown
- **Bronze Layer (Cataloged Enterprise Source)**: Defined in `src/types/auth.ts` (`BRONZE_TABLES`) and audited via `mysql_hospital_db_read_only_inventory.sql`. Preserves the 9 raw MySQL `hospital_db` ingestion tables without exposing direct MySQL connections to browsers.
- **Silver Layer (Live Production Database)**: Hosted in Supabase PostgreSQL (`supabase/migrations/20261017000000_medi_ai_canonical_migration.sql` and `20261023000000_canonical_silver_schema_alignment.sql`). Houses validated, typed, RLS-protected clinical tables powering all four dashboards and live Hybrid RAG queries.
- **Gold Layer (Operational Analytics)**: Currently served via real-time server-side aggregations in `/api/admin/dashboard-stats`, `/api/admin/daily-analytics`, `/api/admin/feedback-analytics`, and `/api/admin/roster` (strictly resolved in `Asia/Kolkata`), with Power BI DirectQuery views planned for future BI reporting.

### Verified Canonical Silver Dataset Scale
| Canonical Table | Verified Live Rows | Primary Operational Role |
| :--- | :---: | :--- |
| `silver_patients` | **95,085+** | Patient Portal identity mapping, demographics, EMR access |
| `silver_doctors` | **1,383+** | Booking Wizard directory, physician profiles, specialty lookup (43 specialties) |
| `silver_staff` | **8,796+** | Inpatient ward operations, nurse shifts, clinical roster management |
| `silver_appointments` | **634+** | Physician consult agenda, patient booking calendar, check-in tracking |
| `silver_encounters` | **158,398+** | Clinical notes, diagnoses, inpatient visits, discharge summaries |
| `silver_prescriptions` | **279,790+** | Medication orders, dosages, durations, refill status |
| `silver_lab_results` | **326,714+** | Diagnostic lab queue, abnormal flags, physician sign-off |
| `silver_feedback` | **127,828+** | Multi-dimensional patient satisfaction & wait-time sentiment analytics |
| `silver_staff_assignment` | **14-Column Contract** | Clinical shift and doctor-to-staff operational assignment ledger |
| `app_users` | **Active** | 1:1 linked platform identity, RBAC roles, `preferences` JSONB |

---

## 5. Supabase PostgreSQL Integration & Authentication

MediAI uses dual Supabase clients configured in `src/server/supabase.ts` and `src/services/supabaseClient.ts`:
- **Service-Role Admin Client (`getSupabaseAdmin()`)**: Server-only (`server.ts`) using `SUPABASE_SERVICE_ROLE_KEY` for user provisioning, cross-table clinical workflows, RAG ingestion, and live operational analytics.
- **Public Anon Client**: Client-side (`supabaseClient.ts`) using `SUPABASE_ANON_KEY` (fetched dynamically via `/api/config` or build env) for Supabase Auth sessions and Google OAuth flows.

### Key Database Security & Reliability Features
- **Row-Level Security (RLS)** enabled across clinical Silver tables, RAG tables (`rag_documents`, `rag_document_chunks`), private storage (`storage.objects` in bucket `rag-documents`), and AI conversation tables (`ai_conversations`, `ai_conversation_messages`).
- **Public Directory View (`public.silver_doctors_public`)**: Exposes active practitioner profiles (`WHERE is_active = true`) to the Booking Wizard and public doctor availability queries without exposing sensitive internal fields.
- **Booking Conflict Trigger (`trg_prevent_appointment_conflict`)**: Database-level guard paired with `src/server/bookingValidation.ts` (`Asia/Kolkata` IANA timezone validation) to eliminate double-booked slots and UTC day-boundary drift.
- **User Preferences Persistence**: `public.app_users.preferences` JSONB column (GIN-indexed) persists UI settings such as `chatbot_enabled` non-destructively without touching clinical records.

---

## 6. JWT Authentication & Role-Based Access Control (RBAC)

### Authentication Flows
1. **Unified Common Login (`POST /api/auth/common-login`)**: Single login interface accepting either a registered **Email Address** or a generated hospital ID (`P######` for Patients, `D######` for Doctors, `S######` for Staff). Returns a Supabase JWT access token, refresh token, and verified role profile.
2. **Streamlined Role-Based Signup (`POST /api/auth/common-register`)**: Public registration supports **Patient**, **Doctor**, and **Staff** accounts only. The **Admin** role is intentionally excluded from public registration to prevent privilege escalation.
3. **Google OAuth Onboarding (`POST /api/auth/oauth/resolve`, `POST /api/auth/oauth/complete-profile`)**: Supports one-click Google sign-in via Supabase Auth with guided onboarding and automatic default `patient` role assignment.
4. **Automatic Token Refresh (`POST /api/auth/refresh`)**: `authService.ts` tracks JWT expiration (`expiresAt`) and transparently refreshes near-expiry tokens before API and chatbot requests.
5. **Concurrency-Safe Atomic Hospital ID Allocator (`HospitalIdAllocator`)**: Allocates unique, collision-checked permanent IDs (`P`, `D`, `S` prefixes) during onboarding.

### Server-Side Enforcement & Governance
- **Middleware Guards**: `authenticateToken` validates Bearer JWTs against Supabase Auth and resolves `public.app_users` 1:1 with `auth.users(id)`. Role guards (`requirePatientRole`, `requireDoctorRole`, `requireStaffRole`, `requireAdminRole`) enforce strict HTTP `401` / `403` isolation.
- **Zero-Trust AI Role Resolution**: `resolveOptionalMediAiUserContext()` derives the caller's role and entity IDs (`userId`, `patientId`, `doctorId`, `staffId`) strictly from the verified JWT + `app_users` row. Client-supplied `role` and `allowed_categories` fields are completely ignored.
- **Executive Role Governance (`POST /api/admin/users/update-role`)**: Allows verified Admins to transition user roles while archiving prior clinical IDs in `historical_identifiers` and logging immutable entries in `/api/admin/audit-logs`.

---

## 7. Four Role-Specific Operational Dashboards

MediAI enforces strict single-role dashboard confinement in `src/App.tsx`:

| Role | Component | Core Implemented Capabilities |
| :--- | :--- | :--- |
| **Patient** (`patient`) | `PatientDashboard.tsx` | Care overview, interactive **Appointment Booking Wizard** (branch, specialty, live slots, channel, priority, cancellation), clinical encounters, prescription tracker, diagnostic lab results with abnormal flags, 6-dimension patient experience feedback form, dedicated full-page & floating **Patient AI Assistant** (with non-destructive toggle). |
| **Doctor** (`doctor`) | `DoctorDashboard.tsx` | Daily consultation agenda, inpatient ward rounds, pending diagnostic lab review with one-click sign-off, clinical encounter & e-prescription authoring modal, ward bed availability lookup, assigning support staff to patients (`/api/doctor/assign-staff`), and floating **Doctor AI Assistant**. |
| **Staff** (`staff`) | `StaffDashboard.tsx` | Interactive Ward Bed Management Grid (status controls: `Occupied`, `Available`, `Cleaning`, `Reserved`, `Maintenance`), triage intake queue, patient vitals telemetry logging modal (HR, BP, SpO2, Temp), personal shift & doctor assignment tracker (`/api/staff/my-assignments`), and floating **Staff AI Assistant**. |
| **Admin** (`admin`) | `AdminDashboard.tsx` | **Date-Filtered Admin Command Center** (`Asia/Kolkata` date picker, Patient Visits, Doctors on Duty, Staff Present, Total Appointments, Department Bar Chart, Status Distribution, 7-Day Comparative Trend), **Feedback Analytics** (`/api/admin/feedback-analytics`), **Workforce Roster & Account-to-Employee Mapping** (`/api/admin/roster`, `/api/admin/users`), **Role Governance & Immutable Audit Logs**, **Hospital Broadcasts**, **RAG Knowledge Base Manager**, and floating **Admin AI Assistant**. |

---

## 8. Role-Specific AI Chatbots & Conversation Isolation

MediAI implements **four distinct role-specific AI chatbot experiences** (plus a restricted public guest guide on the login screen), configured in `src/config/roleChatbots.ts` and mounted via dedicated wrapper components in `src/components/chatbots/`:

| Chatbot | Component | RAG Knowledge Categories | Live DB Authorization |
| :--- | :--- | :--- | :--- |
| **Patient AI Assistant** | `PatientAiAssistant.tsx` | `patients`, `common` | Public doctor counts/availability + own today's appointments |
| **Doctor AI Assistant** | `DoctorAiAssistant.tsx` | `doctors`, `common` | Doctor/staff counts + own today's appointments & assigned staff |
| **Staff AI Assistant** | `StaffAiAssistant.tsx` | `staff`, `common` | Doctor/staff counts + hospital today's appointments & staff assignments |
| **Admin AI Assistant** | `AdminAiAssistant.tsx` | `patients`, `doctors`, `staff`, `common`, `admin` | Full hospital-wide live Silver database metrics (all 6 metrics) |
| **MediAI Hospital Guide** *(Guest)* | `AiHospitalAssistantLauncher.tsx` (`assistantRole="guest"`) | `common` only | Public doctor availability & registered doctor count only |

### Key UX & Isolation Guarantees
- **Distinct Identities**: Each chatbot has its own title, subtitle, welcome heading, welcome message, input placeholder, suggested prompts, and role-specific accent theme while reusing the polished dark-teal `AiHospitalAssistant` shell.
- **Clean Answer-Focused Interface**: The chatbot UI displays clear assistant replies, inline markdown formatting, typing indicators, suggested prompts, quick actions, and a collapsible server-backed conversation history drawer (**New Chat**, switch thread, delete thread). The frontend intentionally omits a Sources/citations panel while preserving source metadata internally on the backend for auditing and diagnostics.
- **Strict Per-User & Per-Role Conversation Isolation (`src/server/aiConversations.ts`)**:
  - Every conversation is owned by `(user_id, role)` linked to `auth.users(id)` and receives a cryptographically unique session ID (`mediai-<role>-<uuid>`).
  - Server endpoints (`GET/POST /api/ai/conversations`, `GET/DELETE /api/ai/conversations/:id`, `POST /api/ai/chat`, `DELETE /api/ai/session/:sessionId`) verify ownership on every operation and reject cross-account or cross-role access with HTTP **`403 Forbidden`** (and unauthenticated requests with **`401 Unauthorized`**).
  - Logging out, session expiration, or switching accounts immediately wipes all `mediai_ai_*` `sessionStorage` keys and resets React component state via `accountScopeKey`.

---

## 9. Advanced RAG Architecture (LangChain, FAISS, pgvector, Embeddings & Groq/Gemini)

MediAI's knowledge retrieval combines an external **Railway FastAPI Advanced RAG service** with **Supabase `pgvector`** role-filtered chunk storage:

```mermaid
sequenceDiagram
    autonumber
    participant User as Authenticated User (React SPA)
    participant Express as MediAI Express Server (server.ts)
    participant SupaDB as Supabase PostgreSQL (pgvector)
    participant Railway as Railway FastAPI RAG (LangChain + Groq)

    User->>Express: POST /api/ai/chat (Bearer JWT, message, conversation_id)
    Express->>Express: Verify JWT → resolve verifiedRole & allowedCategories
    Express->>Express: Verify conversation ownership (user_id + role)
    Express->>SupaDB: retrieveAuthorizedRagChunks (match_rag_documents / FTS)
    SupaDB-->>Express: Category-filtered Active chunks only
    Express->>Railway: POST /api/rag/chat (Bearer RAG_API_KEY, question, session_id, role, allowed_categories)
    Railway->>Railway: Embed query (all-MiniLM-L6-v2, 384-dim)
    Railway->>SupaDB: RPC match_rag_documents(query_embedding, allowed_categories)
    SupaDB-->>Railway: Authorized semantic matches
    Railway->>Railway: LangChain RAG chain + FAISS/pgvector context → Groq LLM synthesis
    Railway-->>Express: Grounded answer + internal source metadata
    Express->>SupaDB: Persist turn to ai_conversation_messages
    Express-->>User: JSON reply + conversationId + queryMode
```

### Pipeline Components
- **Orchestration & Generation (Railway FastAPI)**: Uses **LangChain** retrieval chains with **FAISS / Supabase `pgvector`** vector search and **Groq** LLM inference for low-latency grounded answers.
- **Embeddings Pipeline (`src/server/roleBasedRag.ts`)**:
  - **Primary**: Calls Railway `POST /api/rag/embed` (`sentence-transformers/all-MiniLM-L6-v2`, 384 dimensions) in batches so stored document chunk vectors match query vectors identically.
  - **Optional Fallback**: If Railway returns `404` for `/api/rag/embed` and `GEMINI_API_KEY` is configured on the server, falls back to `@google/genai` (`text-embedding-004`).
- **Database-Enforced Retrieval Filtering**:
  - `public.match_rag_documents(query_embedding, allowed_categories, match_count, match_threshold)` enforces `c.category = ANY(allowed_categories)`, `d.processing_status = 'Active'`, and `vector_dims(c.embedding) = vector_dims(query_embedding)` **before** returning rows.
  - `public.search_rag_documents_by_role(query_text, allowed_categories, match_count)` provides English full-text search fallback using GIN `to_tsvector('english', content)`.
  - Defense-in-depth application filter (`filterChunksByAuthorizedCategories`) guarantees unauthorized category chunks never reach LLM context.

---

## 10. Railway Advanced RAG API Integration

All communication with the Railway Advanced RAG service is proxied strictly server-side from `server.ts`:

- **Base URL Resolution**: Configured via `RAG_API_BASE_URL` (fallback `RAG_API_URL`, default `https://advancerag-production.up.railway.app`).
- **Server-Side Authentication**: Uses `RAG_API_KEY` (or `RAILWAY_RAG_API_KEY`) sent as `Authorization: Bearer <RAG_API_KEY>`. The user's Supabase JWT is **never** forwarded to Railway, and `RAG_API_KEY` is never exposed to the browser.
- **Integrated Railway Endpoints**:
  - `POST /api/rag/chat` — Sends `{ question, session_id, role, allowed_categories }` with verified server-derived permissions.
  - `POST /api/rag/embed` — Generates batch embeddings during Admin PDF/DOCX document ingestion and reprocessing.
  - `DELETE /api/rag/session/:sessionId` — Resets upstream conversational memory when an owned conversation or session is deleted.
- **Multi-Category Admin Retrieval Support (`invokeRailwayRagWithMultiCategorySupport`)**: When an Admin queries across all five categories (`patients`, `doctors`, `staff`, `common`, `admin`) and encounters top-k crowding, the server automatically performs up to two focused category retries strictly within the verified `allowedCategories` set, accompanied by safe diagnostic logging (`verifiedRole`, `allowedCategories`, `categoriesSentToRailway`, returned categories, and chunk count).

See `docs/railway_role_based_rag_extension.md` for the FastAPI contract specification.

---

## 11. Hybrid RAG: Document Retrieval + Live Supabase Silver Queries

Implemented in `src/server/hybridRagQuery.ts`, MediAI prevents stale document counts by routing every user prompt through `classifyChatIntent()` into one of three execution modes:

```mermaid
flowchart TD
    Q["Incoming Chat Question<br/>POST /api/ai/chat"] --> CL["classifyChatIntent(question)"]

    CL -- "Quantitative Live Count Only<br/>(mode = 'live_db')" --> LDB["executeLiveHospitalQueries()<br/>Role-Authorized Silver SQL<br/>(Asia/Kolkata Clock)"]
    CL -- "Policy / Guide / Procedure Only<br/>(mode = 'static_rag')" --> RAG["Railway Advanced RAG +<br/>Role-Filtered pgvector Retrieval"]
    CL -- "Quantitative + Policy Combined<br/>(mode = 'hybrid')" --> PAR["Parallel Execution:<br/>Live Silver SQL + Railway RAG"]

    PAR --> COMB["combineHybridResponses()<br/>Verified Live Stats + Policy Guidance"]
    LDB --> RESP["Persist Turn & Return JSON Reply"]
    RAG --> RESP
    COMB --> RESP
```

### Live Metrics & Role Authorization Matrix

| Live Metric (`LiveMetricIntent`) | Silver Table(s) Queried | Admin | Doctor | Staff | Patient | Guest |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `registered_patients` | `silver_patients` | Hospital | Denied | Denied | Denied | Denied |
| `registered_doctors` | `silver_doctors` | Hospital | Hospital | Hospital | Hospital | Hospital |
| `available_doctors` | `silver_doctors` *(live schedule parser in `Asia/Kolkata`)* | Hospital | Hospital | Hospital | Hospital | Hospital |
| `todays_appointments` | `silver_appointments` *(active `Scheduled`/`Confirmed`)* | Hospital | Self (`doctor_id`) | Hospital | Self (`patient_id`) | Denied |
| `staff_assigned_to_doctors` | `silver_staff_assignment` | Hospital | Self (`doctor_id`) | Hospital | Denied | Denied |
| `registered_staff` | `silver_staff` | Hospital | Hospital | Hospital | Denied | Denied |

- Live queries include an exact hospital-local `asOf` timestamp (`Asia/Kolkata`) and surface honest database errors without ever fabricating zero counts.

---

## 12. Admin Knowledge Base Document Management

Accessible exclusively to verified Admins inside `AdminDashboard.tsx` (`KnowledgeBaseManager.tsx`, `KnowledgeBaseUploadModal.tsx`, `KnowledgeBaseDocumentModal.tsx`):

### Five Role-Based Document Categories

| Folder / Category | Target Content | Accessible By |
| :--- | :--- | :--- |
| `patients` | Patient guides, appointment booking, discharge instructions, insurance, FAQs | Patient, Admin |
| `doctors` | Clinical guidelines, physician protocols, diagnostic workflows | Doctor, Admin |
| `staff` | Nursing & staff SOPs, shift handover procedures, ward coordination | Staff, Admin |
| `common` | Shared hospital policies, visiting hours, campus locations, general rules | Guest, Patient, Doctor, Staff, Admin |
| `admin` | Admin governance, RBAC administration, hospital operations, RAG management (includes `docs/Admin_RAG_Guide.docx`) | Admin only |

### End-to-End Ingestion Workflow (`src/server/roleBasedRag.ts`)
1. **Strict File Validation**: Enforces `.pdf` and `.docx` extensions, 25 MB size limit, sanitized storage paths (path traversal protection), and binary magic-byte inspection (`%PDF-` for PDF, `PK\x03\x04` ZIP header for DOCX).
2. **Private Storage Upload**: Persists original files to Supabase private bucket `rag-documents` under `<category>/<uuid>_<sanitized_name>`.
3. **Text Extraction & Chunking**: Extracts text via `pdf-parse` v2 (PDF) or `mammoth` (DOCX) and splits content into clean overlapping semantic chunks.
4. **Vector Embedding & Indexing**: Generates real embeddings via Railway `/api/rag/embed` (with optional Gemini fallback) and stores chunks in `public.rag_document_chunks`.
5. **Lifecycle & Management**: Tracks status (`Pending` → `Processing` → `Active` / `Failed`), supports searching/filtering by category, status, and file type, generates 60-second signed preview URLs, supports one-click reprocessing (`/reprocess`), and performs cascading deletion of storage objects, document metadata, and vector chunks.

---

## 13. Database Tables & Relationships

```mermaid
erDiagram
    AUTH_USERS ||--|| APP_USERS : "1:1 (id)"
    APP_USERS ||--o| SILVER_PATIENTS : "patient_id"
    APP_USERS ||--o| SILVER_DOCTORS : "doctor_id"
    APP_USERS ||--o| SILVER_STAFF : "staff_id"

    SILVER_PATIENTS ||--o{ SILVER_APPOINTMENTS : "books"
    SILVER_DOCTORS ||--o{ SILVER_APPOINTMENTS : "conducts"
    SILVER_PATIENTS ||--o{ SILVER_ENCOUNTERS : "has"
    SILVER_DOCTORS ||--o{ SILVER_ENCOUNTERS : "attends"
    SILVER_ENCOUNTERS ||--o{ SILVER_PRESCRIPTIONS : "issues"
    SILVER_ENCOUNTERS ||--o{ SILVER_LAB_RESULTS : "orders"
    SILVER_PATIENTS ||--o{ SILVER_FEEDBACK : "submits"
    SILVER_DOCTORS ||--o{ SILVER_FEEDBACK : "receives"
    SILVER_STAFF ||--o{ SILVER_STAFF_ASSIGNMENT : "assigned"
    SILVER_DOCTORS ||--o{ SILVER_STAFF_ASSIGNMENT : "supported_by"

    AUTH_USERS ||--o{ RAG_DOCUMENTS : "uploaded_by"
    RAG_DOCUMENTS ||--o{ RAG_DOCUMENT_CHUNKS : "ON DELETE CASCADE"

    AUTH_USERS ||--o{ AI_CONVERSATIONS : "owns (user_id + role)"
    AI_CONVERSATIONS ||--o{ AI_CONVERSATION_MESSAGES : "ON DELETE CASCADE"
```

### Schema Migrations (`supabase/migrations/`)
Run migrations in chronological order in the Supabase SQL Editor or via Supabase CLI:
1. `20261017000000_medi_ai_canonical_migration.sql` — Core `app_users`, canonical Silver tables, RLS, and conflict triggers.
2. `20261023000000_canonical_silver_schema_alignment.sql` — Canonical column alignment across all Silver entities and `silver_doctors_public` view (`20261023000001_*_rollback.sql` available for rollback).
3. `20261028000000_add_user_preferences_chatbot.sql` — Adds `preferences JSONB` with GIN index on `public.app_users`.
4. `20261130000000_role_based_rag_knowledge_base.sql` — Enables `pgvector`, creates `rag_documents`, `rag_document_chunks`, `match_rag_documents`, `search_rag_documents_by_role`, role helper functions, RLS, and private `rag-documents` storage bucket policies.
5. `20261201000000_add_admin_rag_category.sql` — Adds dedicated `admin` category to `rag_documents`, `rag_document_chunks`, and `get_authorized_rag_categories()`.
6. `20261202000000_role_specific_ai_conversations.sql` — Creates `ai_conversations` and `ai_conversation_messages` with composite indexes and strict `(auth.uid(), app_users.role)` RLS policies.

---

## 14. API Endpoints

All routes are served by `server.ts` on port `3000`.

### System & Database Diagnostics
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/config` | Public | Exposes safe client Supabase URL/Anon key config |
| `GET` | `/api/health` | Public | Express service health check |
| `GET` | `/api/db/health`, `/api/db/status` | Public | Supabase PostgreSQL connectivity status |
| `GET` | `/api/db/diagnostics` | Public | Detailed database diagnostics |
| `POST` | `/api/db/test-connection` | Public | Verifies active database connection |

### Authentication & Identity
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/common-login` | Public | Unified login via Email or Hospital ID (`P`/`D`/`S`) |
| `POST` | `/api/auth/common-register` | Public | Unified signup for Patient, Doctor, or Staff (Admin excluded) |
| `POST` | `/api/auth/login` | Public | Role-aware credential login |
| `POST` | `/api/auth/patient/login` | Public | Patient-specific credential login |
| `POST` | `/api/auth/register` | Public | Registration endpoint |
| `POST` | `/api/auth/oauth/resolve` | Public | Resolves Google OAuth user against `app_users` |
| `POST` | `/api/auth/oauth/complete-profile` | Public | Completes onboarding for Google OAuth patients |
| `POST` | `/api/auth/refresh` | Public | Refreshes Supabase JWT using refresh token |
| `GET` | `/api/auth/verify` | Bearer JWT | Verifies current authenticated session |
| `POST` | `/api/auth/logout` | Public | Signs out active session |
| `POST` | `/api/auth/forgot-password` | Public | Initiates password recovery flow |
| `POST` | `/api/auth/verify-code` | Public | Verifies recovery code |
| `POST` | `/api/auth/reset-password` | Public | Completes password reset |
| `POST` | `/api/auth/patient/change-password` | Public / Temp Token | Updates patient password on first-login requirement |
| `POST` | `/api/auth/update-role` | Admin JWT | Administrative role update |
| `GET` / `POST` | `/api/user/preferences` | Optional / Bearer JWT | Reads and persists `app_users.preferences` JSONB |

### Patient Portal & Appointment Booking
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/patient/dashboard` | Patient JWT | Returns patient profile, appointments, encounters, labs, prescriptions, feedback |
| `POST` | `/api/patient/feedback` | Patient JWT | Submits 6-dimension care experience feedback |
| `GET` | `/api/booking/branches` | Public | Lists hospital branches |
| `GET` | `/api/booking/specialties` | Public | Lists active medical specialties |
| `GET` | `/api/booking/doctors` | Public | Searches active doctors (`silver_doctors_public`) |
| `GET` | `/api/booking/availability` | Public | Computes conflict-free clinic slots in `Asia/Kolkata` |
| `POST` | `/api/booking/create` | Patient JWT | Books appointment with conflict & timezone validation |
| `POST` | `/api/booking/cancel` | Patient JWT | Cancels an owned patient appointment |

### Doctor Clinical Operations
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/doctor/overview` | Doctor JWT | Physician consult agenda, ward patients, pending labs, stats |
| `POST` | `/api/doctor/sign-lab` | Bearer JWT | Electronically signs off a diagnostic lab result |
| `POST` | `/api/doctor/encounter` | Bearer JWT | Creates clinical encounter & e-prescription |
| `GET` | `/api/doctor/staff-candidates` | Bearer JWT | Lists available nursing/clinical staff for assignment |
| `GET` | `/api/doctor/ward-beds` | Bearer JWT | Lists ward bed occupancy status |
| `POST` | `/api/doctor/assign-staff` | Bearer JWT | Assigns clinical staff to a patient/doctor shift |
| `GET` | `/api/doctor/patient-assignments/:patientId` | Bearer JWT | Lists staff assignments for a specific patient |

### Clinical Staff & Ward Operations
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/staff/overview` | Staff JWT | Ward bed grid, triage queue, shift overview |
| `GET` | `/api/staff/my-assignments` | Bearer JWT | Returns authenticated staff member's shift assignments |
| `POST` | `/api/staff/rooms/update-status` | Bearer JWT | Updates ward bed/room status (`Occupied`, `Available`, `Cleaning`, etc.) |
| `POST` | `/api/staff/assignments/update` | Bearer JWT | Updates shift assignment status (alias: `/api/staff/assignment-status`) |
| `POST` | `/api/staff/log-vitals` | Bearer JWT | Logs patient vital signs (HR, BP, SpO2, Temp) |

### Admin Executive Operations & Governance
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/admin/overview` | Admin JWT | High-level executive metrics and department capacity |
| `GET` | `/api/admin/dashboard-stats` | Admin JWT | Date-filtered KPIs (`?date=YYYY-MM-DD`, `Asia/Kolkata`, alias: `/api/admin/daily-analytics`) |
| `GET` | `/api/admin/feedback-analytics` | Admin JWT | Aggregated multi-dimensional patient feedback & sentiment analytics |
| `GET` | `/api/admin/roster` | Admin JWT | Date-synchronized doctor and staff duty roster |
| `GET` | `/api/admin/users` | Admin JWT | Account-to-employee directory with verified mapping states |
| `POST` | `/api/admin/users/update-role` | Admin JWT | Updates user role with clinical ID archiving & audit logging |
| `GET` | `/api/admin/audit-logs` | Admin JWT | Immutable administrative audit ledger |
| `POST` | `/api/admin/broadcast` | Admin JWT | Dispatches operational broadcast announcement |

### Role-Specific AI Chat & Isolated Conversations
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/ai/chat` | Optional / Bearer JWT | Hybrid RAG + Live Silver DB chat endpoint with server-derived RBAC & conversation persistence |
| `GET` | `/api/ai/conversations` | Bearer JWT | Lists conversations owned exclusively by `(user_id, role)` |
| `POST` | `/api/ai/conversations` | Bearer JWT | Creates a new isolated conversation with unique `mediai-<role>-<uuid>` session ID |
| `GET` | `/api/ai/conversations/:id` | Bearer JWT (Owner) | Fetches owned conversation & messages (`403` on cross-account/role access) |
| `DELETE` | `/api/ai/conversations/:id` | Bearer JWT (Owner) | Deletes owned conversation, messages, and upstream Railway session |
| `DELETE` | `/api/ai/session/:sessionId` | Optional / Owner | Resets a Railway session (blocked with `403` if owned by another user/role) |

### Admin RAG Knowledge Base Management
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/admin/rag/documents` | Admin JWT | Lists documents with category/search filters and per-folder counts |
| `GET` | `/api/admin/rag/documents/:id` | Admin JWT | Fetches single document metadata and processing status |
| `GET` | `/api/admin/rag/documents/:id/preview-url` | Admin JWT | Generates a 60-second signed Supabase Storage preview URL |
| `POST` | `/api/admin/rag/documents/upload` | Admin JWT | Multipart PDF/DOCX upload (`file`, `category`, `title`, `description`), chunking & embedding |
| `POST` | `/api/admin/rag/documents/:id/reprocess` | Admin JWT | Re-extracts, re-chunks, and re-embeds an existing document |
| `DELETE` | `/api/admin/rag/documents/:id` | Admin JWT | Deletes storage file, metadata, and cascaded vector chunks |

---

## 15. Installation & Environment Configuration

### Prerequisites
- **Node.js**: v20+ or v22 LTS
- **npm**: v10+
- **Supabase Project**: PostgreSQL 15+ with `pgvector` extension enabled
- **Railway Advanced RAG Service**: Running FastAPI endpoint exposing `/api/rag/chat` and `/api/rag/embed`

### Environment Variables (`.env`)
Copy `.env.example` to `.env` and populate values. Never commit real secrets to version control.

| Variable | Required | Scope | Description |
| :--- | :---: | :--- | :--- |
| `SUPABASE_URL` *(or `VITE_SUPABASE_URL`)* | **Yes** | Server / Client | Supabase project HTTPS URL |
| `SUPABASE_ANON_KEY` *(or `VITE_SUPABASE_ANON_KEY`)* | **Yes** | Server / Client | Supabase public anonymous key |
| `SUPABASE_SERVICE_ROLE_KEY` | **Yes** | Server Only | Confidential service-role key for `server.ts` admin operations |
| `RAG_API_BASE_URL` *(or `RAG_API_URL`)* | **Yes** | Server Only | Base URL of the Railway Advanced RAG FastAPI service (e.g. `https://advancerag-production.up.railway.app`) |
| `RAG_API_KEY` *(or `RAILWAY_RAG_API_KEY`)* | **Yes** | Server Only | Bearer secret authenticating MediAI server calls to Railway RAG |
| `DATABASE_URL` | Optional | Server Only | Direct/pooled PostgreSQL connection string for CLI migrations |
| `GEMINI_API_KEY` | Optional | Server Only | Optional fallback for Gemini `text-embedding-004` if Railway `/api/rag/embed` is absent |
| `HOSPITAL_TIMEZONE` | Optional | Server Only | IANA hospital timezone (recommended: `Asia/Kolkata`) |
| `HOSPITAL_INVITE_CODES` | Optional | Server Only | Comma-separated invite tokens for clinical staff onboarding |
| `ADMIN_INVITATION_CODES` | Optional | Server Only | Comma-separated invite tokens for administrator provisioning |
| `APP_URL` | Optional | Server Only | Public application origin URL for OAuth redirects |
| `PORT` | Optional | Server Only | Server listen port (default: `3000`) |
| `NODE_ENV` | Optional | Server Only | `development` or `production` |

### Local Setup & Commands

```bash
# 1. Install dependencies
npm install

# 2. Start full-stack dev server (Express API + Vite middleware on http://localhost:3000)
npm run dev

# 3. Run TypeScript static type checking
npm run lint

# 4. Run all 89 automated unit & integration tests (requires server running on port 3000)
npm run test

# 5. Build production frontend bundle into /dist
npm run build

# 6. Run production server
NODE_ENV=production npm run start
```

### Automated Test Suites (`tests/`)
| Test File | Tests | Coverage |
| :--- | :---: | :--- |
| `tests/bookingValidation.test.ts` | 17 | Slot boundaries, `Asia/Kolkata` timezone validation, conflict checks |
| `tests/aiChatbot.test.ts` | 8 | Input sanitization, emergency guardrails, directory grounding, preferences |
| `tests/adminDashboardAnalytics.test.ts` | 15 | Date-filtered Admin KPIs, department stats, status breakdowns |
| `tests/googlePatientAuth.test.ts` | 9 | Google OAuth resolution, onboarding, default patient role isolation |
| `tests/hybridRagQuery.test.ts` | 17 | Intent classification (`live_db`/`static_rag`/`hybrid`), schedule parsing, live DB RBAC |
| `tests/roleBasedRag.test.ts` | 19 | Role category matrix, PDF/DOCX validation, chunking, Railway embeddings, RBAC retrieval |
| `tests/roleChatbotsIsolation.test.ts` | 4 | Four distinct chatbot profiles, unique session IDs, account-switch isolation, `403` enforcement |
| **Total** | **89** | Executed via `npm run test` (`tsx --test tests/*.test.ts`) |

Additional verification scripts are available in `scripts/` (e.g., `node scripts/test_unified_auth_flow.js`, `node scripts/test_admin_role_change.js`).

---

## 16. Deployment Architecture

```mermaid
flowchart LR
    Users["Hospital Users<br/>(Patients · Doctors · Staff · Admins)"] -- "HTTPS" --> AppHost["Cloud Run / Container Host<br/>Node.js + TSX (server.ts)<br/>Serves Vite /dist + Express /api/*<br/>Port 3000"]

    AppHost -- "TLS · Service Role & JWT Auth" --> SupaCloud["Supabase Cloud<br/>PostgreSQL 15+ (pgvector)<br/>Supabase Auth<br/>Private Storage (rag-documents)"]
    AppHost -- "HTTPS · Bearer RAG_API_KEY" --> RailCloud["Railway Cloud<br/>FastAPI Advanced RAG<br/>LangChain · FAISS / pgvector<br/>all-MiniLM-L6-v2 · Groq LLM"]
    RailCloud -- "TLS · match_rag_documents RPC" --> SupaCloud
```

### Production Checklist
1. Execute all SQL migrations in `supabase/migrations/` in chronological order in Supabase.
2. Run `npm run build` to generate the optimized static frontend in `/dist`.
3. Configure `NODE_ENV=production` and inject all required secrets (`SUPABASE_*`, `RAG_API_BASE_URL`, `RAG_API_KEY`, `HOSPITAL_TIMEZONE`) via your hosting provider's secret manager.
4. Start the unified production server with `npm run start` (`tsx server.ts`).

---

## 17. Project Folder Structure

```text
MediAI/
├── server.ts                                 # Express API server, auth/RBAC, Hybrid RAG router, KB ingestion, Vite middleware
├── index.html                                # SPA HTML entry point
├── package.json                              # Dependencies and scripts (dev, start, build, lint, test)
├── vite.config.ts                            # Vite + React + Tailwind v4 build config
├── tsconfig.json                             # TypeScript compiler configuration
├── metadata.json                             # Application metadata & capabilities
├── .env.example                              # Environment variable template (no secrets)
├── mysql_hospital_db_read_only_inventory.sql # Read-only MySQL Bronze/Silver audit script
├── docs/
│   ├── Admin_RAG_Guide.docx                  # Comprehensive 12-domain Admin knowledge document
│   └── railway_role_based_rag_extension.md   # Railway FastAPI ChatRequest, pgvector RPC & /api/rag/embed contract
├── public/
│   └── assets/                               # Static public assets
├── supabase/
│   └── migrations/
│       ├── 20261017000000_medi_ai_canonical_migration.sql
│       ├── 20261023000000_canonical_silver_schema_alignment.sql
│       ├── 20261023000001_canonical_silver_schema_alignment_rollback.sql
│       ├── 20261028000000_add_user_preferences_chatbot.sql
│       ├── 20261130000000_role_based_rag_knowledge_base.sql
│       ├── 20261201000000_add_admin_rag_category.sql
│       └── 20261202000000_role_specific_ai_conversations.sql
├── src/
│   ├── App.tsx                               # Top-level routing, role confinement, logout chat cleanup
│   ├── main.tsx                              # React entry point
│   ├── index.css                             # Tailwind CSS v4 global stylesheet
│   ├── config/
│   │   └── roleChatbots.ts                   # Distinct chatbot profiles for patient, doctor, staff, admin, guest
│   ├── components/
│   │   ├── PatientDashboard.tsx              # Patient portal, EMR, feedback, Patient AI workspace
│   │   ├── DoctorDashboard.tsx               # Clinical consults, inpatient rounds, lab sign-off, staff assignment
│   │   ├── StaffDashboard.tsx                # Ward bed matrix, triage intake, vitals logging, shift assignments
│   │   ├── AdminDashboard.tsx                # Date-filtered KPIs, feedback analytics, roster, user governance, KB
│   │   ├── AppointmentBookingWizard.tsx      # Multi-step conflict-free appointment booking flow
│   │   ├── AiHospitalAssistant.tsx           # Reusable role-aware chatbot shell + isolated conversation drawer
│   │   ├── AiHospitalAssistantLauncher.tsx   # Floating role-specific launcher button
│   │   ├── AiHospitalAssistantLogo.tsx       # Custom SVG MediAI robot emblem
│   │   ├── chatbots/
│   │   │   ├── PatientAiAssistant.tsx        # Dedicated Patient AI Assistant & launcher
│   │   │   ├── DoctorAiAssistant.tsx         # Dedicated Doctor AI Assistant & launcher
│   │   │   ├── StaffAiAssistant.tsx          # Dedicated Staff AI Assistant & launcher
│   │   │   └── AdminAiAssistant.tsx          # Dedicated Admin AI Assistant & launcher
│   │   ├── KnowledgeBaseManager.tsx          # Admin 5-category RAG folder browser & status filters
│   │   ├── KnowledgeBaseUploadModal.tsx      # Admin PDF/DOCX upload & category assignment modal
│   │   ├── KnowledgeBaseDocumentModal.tsx    # Document metadata inspection & signed preview modal
│   │   ├── LoginScreen.tsx                   # Unified email / hospital ID login + Google SSO
│   │   ├── SignupScreen.tsx                  # Streamlined Patient / Doctor / Staff registration
│   │   ├── ForgotPasswordScreen.tsx          # Password recovery flow
│   │   ├── ChangePasswordScreen.tsx          # First-login password update screen
│   │   ├── AuthCallback.tsx                  # OAuth callback handler
│   │   ├── GoogleOnboardingScreen.tsx        # Guided onboarding for new Google OAuth patients
│   │   ├── ArchitectureInfoModal.tsx         # Medallion & roadmap architecture viewer
│   │   ├── LeftBrandPanel.tsx                # Brand showcase panel
│   │   ├── PatientJourneyAnimation.tsx       # Healthcare visual animation
│   │   ├── PasswordStrengthIndicator.tsx     # Password validation indicator
│   │   ├── RoleSelector.tsx                  # Role selection UI helper
│   │   └── ErrorBoundary.tsx                 # React error boundary
│   ├── server/
│   │   ├── supabase.ts                       # Server-side Supabase service-role client initialization
│   │   ├── authSecurity.ts                   # Password hashing & auth security utilities
│   │   ├── bookingValidation.ts              # IANA hospital timezone & appointment slot validation
│   │   ├── hybridRagQuery.ts                 # Intent classifier, live Silver SQL queries & RBAC matrix
│   │   ├── roleBasedRag.ts                   # PDF/DOCX validation, chunking, embeddings, pgvector/FTS retrieval
│   │   └── aiConversations.ts                # Server-side per-user/per-role conversation ownership store
│   ├── services/
│   │   ├── apiConfig.ts                      # API endpoint configuration
│   │   ├── supabaseClient.ts                 # Browser Supabase Auth client
│   │   ├── authService.ts                    # Login, signup, JWT refresh, session & AI storage cleanup
│   │   ├── patientService.ts                 # Patient portal & booking API client
│   │   ├── adminService.ts                   # Admin analytics, roster, governance & audit API client
│   │   ├── aiChatService.ts                  # Role-isolated AI chat & conversation CRUD client
│   │   └── knowledgeBaseService.ts           # Admin RAG document management API client
│   ├── data/
│   │   └── roles.ts                          # Hospital role metadata & labels
│   ├── types/
│   │   ├── auth.ts                           # Role types, AuthUser, Bronze/Silver schema definitions
│   │   └── patient.ts                        # Patient EMR, appointment, lab, prescription & feedback types
│   └── utils/
│       ├── sanitizer.ts                      # Input sanitization helpers
│       └── validation.ts                     # Form & credential validation rules
├── tests/
│   ├── adminDashboardAnalytics.test.ts       # Admin date-filtered KPI tests
│   ├── aiChatbot.test.ts                     # Chatbot guardrails & preference tests
│   ├── bookingValidation.test.ts             # Timezone & slot boundary tests
│   ├── googlePatientAuth.test.ts             # Google OAuth patient flow tests
│   ├── hybridRagQuery.test.ts                # Hybrid RAG & live DB authorization tests
│   ├── roleBasedRag.test.ts                  # Role-based RAG ingestion, embeddings & retrieval tests
│   └── roleChatbotsIsolation.test.ts         # Multi-role chatbot & conversation isolation E2E tests
└── scripts/                                  # Standalone auth, OAuth, and DB verification scripts
```

---

## 18. Future Enhancements

- **Gold Layer Power BI Analytics**: Materialize `gold_hospital_operations_kpis` views in PostgreSQL and connect Microsoft Power BI via DirectQuery for longitudinal executive BI reporting.
- **Automated Bronze-to-Silver ETL Pipelines**: Schedule incremental ingestion pipelines syncing enterprise `hospital_db` Bronze records into Supabase Silver tables with data-quality monitoring.
- **Real-Time Ward & Clinical Notifications**: Stream live bed occupancy transitions, critical lab alerts, and triage queue updates to Doctor and Staff dashboards via Supabase Realtime / WebSockets.
- **HL7 FHIR / EHR Interoperability**: Add standardized FHIR R4 import/export endpoints for patients, encounters, prescriptions, and diagnostic reports.
- **Multi-Language Patient AI & Accessibility**: Expand the Patient AI Assistant to support multilingual hospital guides and voice-assisted accessibility.
- **Automated End-to-End Browser Regression Suite**: Add headless browser verification covering multi-role login switching, booking wizard flows, and Knowledge Base uploads in CI/CD.

---

## License & Compliance Notice

This software is built for healthcare clinical operations and administrative workflows. Ensure full compliance with **HIPAA**, **HITECH**, **GDPR**, or applicable regional health-data regulations—including Business Associate Agreements (BAAs), encryption key governance, and audit retention policies—before processing live Protected Health Information (PHI) in clinical production environments.
