# MailChat — Supabase Cloud Edition (Permanent Database & Media Storage)

This version replaces local SQLite and local disk uploads with **Supabase PostgreSQL** and **Supabase Storage**, so all user accounts, messages, voice notes, photos, and stories are saved permanently in the cloud—even on free hosting tiers like Render.

## Step 1: Set Up Your Free Supabase Project (3 Minutes)
1. Go to **[supabase.com](https://supabase.com)** and create a free account & project (e.g., `mailchat-db`).
2. In your Supabase Dashboard, open **SQL Editor** -> **New Query**.
3. Copy the entire contents of `supabase_setup.sql` from this folder, paste it into the SQL Editor, and click **Run**.
   * This automatically creates all 6 tables (`users`, `rooms`, `room_members`, `messages`, `stories`, `settings`) and the public storage bucket (`mailchat-media`).
4. Go to **Project Settings** (gear icon at bottom left) -> **API**, and copy:
   * **Project URL** (`SUPABASE_URL`)
   * **`service_role` secret key** (`SUPABASE_SERVICE_ROLE_KEY`)

## Step 2: Configure `.env` & Run Locally
1. Open `.env` and paste your `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (plus your Brevo/Gmail SMTP keys).
2. Run:
   ```bash
   npm install
   npm start
   ```
3. Open `http://localhost:3000`.

## Step 3: Deploy Online for Free (GitHub + Render)
1. Push this folder to a GitHub repository (`.env` is automatically excluded by `.gitignore`).
2. Create a free **Web Service** on **render.com** connected to your GitHub repo (`Build Command: npm install`, `Start Command: npm start`).
3. Add your `.env` keys (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `JWT_SECRET`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`) in Render's **Environment** tab and click **Deploy**.
"# mailchat" 
