# Kathir — Engineering & Software Placement Portfolio

Full-stack portfolio built with React, TypeScript, Tailwind CSS, Express, Drizzle ORM (PostgreSQL), and Firebase Authentication.

## Cloud Database & Local Setup in VS Code

- **In AI Studio**: The app runs directly on **Google Cloud SQL (PostgreSQL, `asia-southeast1`)**—no manual setup needed.
- **Locally in VS Code (with Supabase)**:
  1. **Install dependencies**
     ```bash
     npm install
     ```
  2. **Copy `.env.example` to `.env`** and paste your Supabase **Connect → Session pooler** values (`host`, `port=5432`, `database=postgres`, `user=postgres.<project-ref>`, your DB `password`, and `SQL_SSL="true"`).
     *(Never commit `.env`—it is already excluded in `.gitignore`.)*
  3. **Push database schema & start dev server**
     ```bash
     npx drizzle-kit push --config=src/db/drizzle.config.ts
     npm run dev
     ```
     Open `http://localhost:3000` (initial portfolio data seeds automatically on first load).

## Verification Scripts

- Type-check: `npm run lint`
- Unit tests: `npm test`
- Production build: `npm run build`

## Git Commit Checklist

- Ensure Git user identity is configured once on your machine:
  ```bash
  git config user.name "Your Name"
  git config user.email "your-email@example.com"
  ```
- Temporary folders (`node_modules/`, `dist/`, `.playwright-cli/`, `.aistudio/`, `.env`) are ignored in `.gitignore`.
