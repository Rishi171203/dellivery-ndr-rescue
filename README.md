# 🚚 Dellivery NDR Rescue

### Turning failed deliveries into successful deliveries.

**Dellivery NDR Rescue** is a delivery-exception management platform built to help logistics teams reduce Return-to-Origin (RTO) losses. It combines shipment visibility, multilingual customer conversations, structured delivery-resolution workflows, and human-in-the-loop operations.

<p align="center">

[🌐 Live Application](https://dellivery-ndr-rescue-omega.vercel.app/) · [⚙️ Backend API](https://dellivery-ndr-rescue-f8gz.onrender.com) · [💻 GitHub Repository](https://github.com/Rishi171203/dellivery-ndr-rescue)

</p>

---

## 🌟 Project Overview

A failed delivery can lead to customer dissatisfaction, operational overhead, and unnecessary RTO costs.

Dellivery NDR Rescue helps operations teams respond to failed delivery attempts, understand customer intent, collect missing information, coordinate reattempts, and escalate cases to human operators when necessary.

### Key Features

- 📦 **Shipment Dashboard** — Monitor open NDR shipments and delivery exceptions.
- 💬 **Customer Conversations** — Manage structured customer interactions.
- 🌐 **Multilingual Support** — Conversation workflows for English, Hindi, Hinglish, and Tamil.
- 📍 **Address Resolution** — Collect address and pincode information.
- 🔄 **Delivery Reattempts** — Support structured reattempt workflows.
- 👨‍💻 **Human Takeover** — Operators can take over, reply, resume, and close conversations.
- 🏷️ **Brand Configuration** — Configure brand-level policies and behavior.
- ⚙️ **Automation Monitoring** — Inspect supported background jobs.
- 📊 **Evaluation Pipeline** — Evaluate conversation outcomes against supplied datasets.

## 🔐 Operator Sign-in

The operations dashboard is protected by operator authentication.

1. Open the [Live Application](https://dellivery-ndr-rescue-omega.vercel.app/).
2. Enter the operator API token on the sign-in screen.
3. Click **Sign in** to access the operations dashboard.

**Need demo access?**

Contact the project owner to request the operator API token.

> The operator token is a protected deployment credential and is not included in this public repository.

## 🖥️ Application Modules

| Module | Description |
|---|---|
| Shipments | Monitor open NDR shipments |
| Conversations | Review and manage customer conversations |
| Brands | Configure brand-specific settings |
| Automation | Monitor supported background jobs |
| Customer Chat | Explore the synthetic customer conversation demo |

## 🏗️ System Architecture

```mermaid
flowchart TD
    A[Operations Dashboard] --> B[Fastify API]
    C[Customer Demo Chat] --> B

    B --> D[Operations Services]
    B --> E[Conversation Services]
    B --> F[Brand Services]
    B --> G[Automation Services]

    D --> H[Read-only TMS Adapter]
    E --> I[Conversation Engine]
    E --> J[Action Services]
    J --> K[Isolated Demo Simulator]

    D --> L[(PostgreSQL)]
    E --> L
    F --> L
    G --> L
```

## 🛠️ Technology Stack

| Layer | Technologies |
|---|---|
| Frontend | React, TypeScript, Vite |
| Backend | Node.js, TypeScript, Fastify |
| Validation | Zod |
| Database | PostgreSQL |
| Testing | Vitest |
| Frontend Deployment | Vercel |
| Backend Deployment | Render |

## 🛡️ TMS Integration & Safety

The application separates real shipment visibility from synthetic demonstrations.

- Real TMS integration operates in **read-only mode**.
- Unsupported real TMS write operations fail closed.
- Customer demo conversations use a separate synthetic simulator.
- Demo actions do not modify live TMS shipments.
- External WhatsApp/SMS messaging is not enabled.
- Outreach automation is disabled by default and simulator-only.
- The customer demo is explicitly identified as simulated.

## 📊 Evaluation

The project includes an offline evaluation pipeline using the supplied NDR events and sample conversations.

Run the evaluator:

```bash
npm run eval
```

Generated reports:

- `docs/evaluation-report.json`
- `docs/evaluation-report.md`

The evaluator checks structured outcomes and action correctness. Only explicitly confirmed successful actions count as rescued deliveries.

## 📁 Project Structure

```text
dellivery-ndr-rescue/
│
├── packages/
│   ├── backend/
│   │   └── src/
│   ├── frontend/
│   │   └── src/
│   └── shared/
│
├── fixtures/
├── docs/
│   ├── evaluation-report.json
│   └── evaluation-report.md
│
├── package.json
├── package-lock.json
└── README.md
```

## 🚀 Run Locally

### Prerequisites

- Node.js 24+
- npm
- PostgreSQL for database-backed workflows

### Installation

```bash
git clone https://github.com/Rishi171203/dellivery-ndr-rescue.git

cd dellivery-ndr-rescue

npm ci
```

### Run verification

```bash
npm test
npm run typecheck
npm run build
npm run eval
```

Use the repository's configured development scripts to start the frontend and backend.

## ⚙️ Environment Variables

Configure deployment secrets in your hosting platform. Never commit production credentials to Git.

| Variable | Purpose |
|---|---|
| `TMS_MODE` | Selects TMS integration mode |
| `TMS_BASE_URL` | TMS API base URL |
| `TMS_API_KEY` | TMS authentication credential |
| `DATABASE_URL` | PostgreSQL connection |
| `OPS_API_TOKEN` | Operator API authentication |
| `OPS_OPERATOR_ID` | Operator identity |
| `CORS_ALLOWED_ORIGINS` | Allowed frontend origins |
| `VITE_API_BASE_URL` | Frontend backend URL |

## ⚠️ Current Limitations

- Real TMS integration is read-only.
- Real TMS write contracts are not implemented.
- External messaging providers are not connected.
- Customer chat demonstration uses synthetic data.
- Operator authentication uses a shared API token rather than a multi-user identity provider.

## 👨‍💻 Contact & Connect

Rishi Singh 
AI Engineer | Backend Developer

- 📧 **Email**: [singhrishi17122003@gmail.com](mailto:singhrishi17122003@gmail.com)
- 📱 **Phone:** [+91 9907560009](tel:+919907560009)
- 💻 **GitHub:** [github.com/Rishi171203](https://github.com/Rishi171203)
- 🔗 **LinkedIn:** [Rishi Singh](https://www.linkedin.com/in/rishi-singh-4166b128a/)

For project questions, collaboration, feedback, or demo access, feel free to get in touch.

---

<p align="center">

**Built for the AccioJob India AI Open — Round 2 FDE Challenge.**

*Designed to make delivery operations smarter, safer, and more efficient.*

</p>