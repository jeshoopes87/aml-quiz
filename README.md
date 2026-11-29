# AML Quiz: send a quiz to employees, collect signed results

Runs on **Netlify** (the website) and **Supabase** (the database). GitHub holds the code so Netlify can deploy it. Texting is done **from your own phone** for now; Twilio can be switched on later by adding three settings, with no code changes.

What it does:

- **Quiz builder:** as many multiple-choice questions as you need (2 to 4 answers each). Blank questions are skipped. Set a passing score.
- **Send again:** **Send again as a new round** copies a quiz so you can send it again later. Earlier results are kept on the original. **New quiz → Start from an existing quiz** does the same from a dropdown.
- **Edit and rename:** **Edit** works on any quiz. If people have already taken it and you change questions or answers, your changes are saved as a new version (e.g. "Title (v2)") and the original keeps its results. Title, instructions and passing score changes save in place.
- **Retake for people who failed:** on a quiz's results, send everyone who failed (or the people you tick) a new round with the same questions, with the answer choices shuffled so the right answer moves to a different letter.
- **Delete quiz:** on the Quizzes list and each quiz page. A quiz with results asks you to type DELETE first.
- **Employees:** a **Bulk upload employees** button takes an Excel (.xlsx) or CSV list. You can put the whole upload into a group (e.g. Tellers), and optionally replace that group's list so people who left are removed (their past results are kept). **Add one employee** handles new hires one at a time. People are matched by phone number, so re-uploading updates them instead of duplicating. Only name, phone and group are stored; addresses and other columns are ignored.
- **Upload a quiz file:** on **New quiz**, pick a PDF, Word file (.docx) or a photo of a paper quiz. The questions and choices are filled in for you to check, then you pick the correct answers and save. Scanned pages and photos are read with free text recognition that runs in your browser (Tesseract.js), so there's no subscription. A "Reading your file…" message shows while it works; if the reading tools can't download (some work networks block cdnjs.cloudflare.com or cdn.jsdelivr.net) it says so. Answer keys written in the file ("Answer: C") are picked up automatically; highlighted answers aren't, so you choose those.
- **Import quizzes:** load ready-made quizzes from a `.json` quiz file (**Import quizzes** on the Quizzes page). **Save as file** on any quiz downloads it in the same format, as a backup or to move it.
- **Search:** find anyone by name, phone number or group on the employee list and on each quiz's results.
- **Personal links:** one click creates a private link for every employee. Next to each name there's a **Text** button that opens your phone's Messages app with the number and message filled in, and a **Copy link** button. Either one marks the person as texted.
- **Employee side:** they answer on their phone, then **sign** (finger-drawn or typed) under "I confirm I personally completed this quiz."
- **Results:** who's done, scores, **Passed** / **Failed** filters, **which wrong answer each person picked** (click a name to see what they missed), each question shown the way employees saw it with how many picked each answer (wrong picks in red), and the signature with a timestamp. Each result prints or saves as a PDF, and everything downloads as a CSV.

---

## Setup (about 15 minutes, all in the browser)

### Step 1: Supabase (the database)

1. Go to **supabase.com** → **New project**. Pick any name (e.g. `aml-quiz`), choose a region near you, and set a **database password**. Use **only letters and numbers** in the password (symbols break the connection string). Save the password somewhere safe.
2. When the project is ready, click **Connect** at the top of the project page.
3. Under **Connection string**, choose **Transaction pooler** (port **6543**). Copy the URI. It looks like:
   `postgresql://postgres.abcdefgh:[YOUR-PASSWORD]@aws-0-us-east-1.pooler.supabase.com:6543/postgres`
4. Replace `[YOUR-PASSWORD]` (including the brackets) with your password. Keep this full line for Step 3.

You don't need to create any tables. The app creates them itself the first time it runs, in a private `amlquiz` schema with row-level security on.

### Step 2: GitHub (holds the code)

1. Unzip `aml-quiz-app.zip` on a computer.
2. On **github.com**, click **+** → **New repository**. Name it `aml-quiz`, choose **Private**, and click **Create repository**. Don't add a README.
3. On the empty repo page, click **uploading an existing file**.
4. Open the unzipped `aml-quiz` folder, select **everything inside it** (including the `netlify` and `public` folders), and drag it all into the browser. Click **Commit changes**.
5. Check the repo shows `app.js`, `package.json`, `netlify.toml`, and the folders `netlify` and `public`. If `netlify.toml` or the folders are missing, drag them in again.

### Step 3: Netlify (the website)

1. On **app.netlify.com**: **Add new site** (or **Add new project**) → **Import an existing project** → **GitHub** → pick `aml-quiz`.
2. Leave the build settings as they are (they come from `netlify.toml`).
3. Before deploying, open **Environment variables** (or after deploying: **Site configuration → Environment variables**) and add:

| Key | Value |
|---|---|
| `DATABASE_URL` | The full Supabase line from Step 1 |
| `ADMIN_PASSWORD` | A password for the admin pages, at least 10 characters |
| `ORG_NAME` | Your company name (shows on pages and in the text message) |
| `TIMEZONE` | Optional. e.g. `America/Chicago`, `America/Denver`, `America/Los_Angeles`. Default is `America/New_York` |

4. Click **Deploy**. If you added the variables after the first deploy, go to **Deploys → Trigger deploy → Deploy site** so they take effect.
5. Open `https://<your-site>.netlify.app/admin` and log in with your `ADMIN_PASSWORD`.

Optional: give it a nicer address under **Domain management** (for example `quiz.yourcompany.com`).

---

## Trying it out

1. **Employees → Bulk upload**: pick your CSV (or paste rows). Columns named `name` and `phone` work, as do `First Name` / `Last Name` / `Mobile`. Bad rows are listed so you can fix them. Uploading the same number again updates the name instead of making a duplicate. Start with yourself and a couple of coworkers.
2. **+ New quiz**: enter the 10 questions and mark the right answer for each. Use **Preview** to see what employees see.
3. On the quiz page, click **Create quiz links**.
4. **Open the quiz page on your phone** (log in there too). Tap **Text** next to a name. Messages opens with their number and the message filled in. Hit send.
5. Results appear on the quiz page as people finish. Click **View & signature** for anyone's full result.

You can edit the text message on the quiz page. `{link}` becomes each person's own link and `{first}` their first name.

Once anyone has submitted, changing questions creates a new version so every result stays graded against the questions that person saw. To send the same quiz again, use **Send again as a new round**, or **Retake for people who failed**. Removing someone from the employee list keeps their past results. **Let them retake** on a result page clears it so the same link works again.

---

## Later: automatic texting with Twilio

When you're ready to text all 600 at once instead of one by one:

1. Create a Twilio account, buy a number (about $1.15/month) and create a **Messaging Service** with it.
2. Register for **A2P 10DLC** (Messaging → Regulatory Compliance): register your brand and a campaign for "required training quizzes sent to our own employees." US carriers block unregistered business texts. Approval takes from a few days to a couple of weeks. Fees are roughly $20 one-time plus $2–10/month. A toll-free number with toll-free verification is the alternative.
3. In Netlify, add `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_MESSAGING_SERVICE_SID`, then redeploy.

The quiz page then shows **Text the quiz to N employees**, **Remind who haven't finished**, and **Retry failed** buttons. Texts go out in batches of 50 while the page stays open. "Reply STOP to opt out" is added to the message automatically. Each round to all 600 costs about **$7–9** (Twilio's price per text plus carrier fees): https://www.twilio.com/en-us/sms/pricing/us

Only text employees who gave you their mobile number for work contact.

---

## Costs while testing

- **Netlify:** free tier is plenty.
- **Supabase:** free tier is plenty. Free projects pause after about a week with no activity. If that happens, click **Restore** in Supabase. The Pro plan ($25/month) never pauses, if you want that for the real rollout.
- **Texting from your phone:** free (normal messaging).

## Security notes

- Admin pages need the password. Sessions last 12 hours, and repeated wrong passwords are slowed down.
- Quiz links are random 10-character codes that can't be guessed. Each one only opens that person's quiz.
- The database tables are private: Supabase's public API can't read them. Only the app can, through `DATABASE_URL`. Never share that value.

## Files

- `app.js`: the whole app (pages and logic)
- `store.js`: database (creates tables automatically)
- `sms.js`: Twilio texting (off until the Twilio settings exist)
- `lib.js`: helpers (CSV reading, phone formatting)
- `public/`: styles, signature pad, admin buttons, sample CSV
- `netlify/functions/app.js` and `netlify.toml`: Netlify wiring
- `server.js`: run on a computer for testing: `npm install`, then `ADMIN_PASSWORD=... DATABASE_URL=... npm start`
