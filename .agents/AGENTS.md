# Project Rules

## Safe UI Component Refactoring
When refactoring UI components (like replacing `<Card>` with `<FormSection>`):
1. **Avoid fuzzy multi-line replacements** that can accidentally swallow surrounding lines (especially TypeScript interfaces or closing tags).
2. **Be extremely precise** with line numbers in `replace_file_content` and ensure the exact lines and brackets match perfectly.
3. If applying bulk replacements, do it carefully chunk by chunk and run a manual check or let Vite catch the syntax errors if they happen, but prioritize exact replacements.
4. If a syntax error occurs (e.g., Vite build fails with `[plugin:vite:react-babel] Unexpected token`), use `git restore` on the file and apply the edits line-by-line meticulously instead of trying to patch the broken syntax.
5. **Double/Duplicate lines:** Pay close attention to the lines surrounding the replacement chunks in `multi_replace_file_content`. A common mistake is replacing `return (` with another `return (` but capturing the lines incorrectly, resulting in `return ( return (`. Always check the unified diff.

## Document Prototype Layout Rules
When applying the "Document Prototype" spirit to a page to maintain visual consistency:
1. **Main Container Wrapper**: Wrap all sections (including the `PageHeader`) inside a `<main className="document-prototype-column">`.
2. **Header Consistency**: The `<PageHeader>` MUST be placed inside the `<main className="document-prototype-column">` to ensure it shares the same `max-width` and centering as the `FormSection` cards below it. This provides a unified visual alignment.
3. **Card Types**: Always use `<FormSection>` instead of `<Card>` or `<section>` tags.
4. **Width Tuning**: If the page contains a data table that requires more horizontal space (like invoices), add an inline style to increase the wrapper's max-width (e.g., `style={{ maxWidth: '1280px' }}`).
5. **Action Wrapping**: If table action buttons wrap onto multiple lines causing UI glitches, add `style={{ flexWrap: 'nowrap' }}` to their wrapper (usually `.actions`).
6. **Card Priority & Stacking**: Stack the sections vertically based on importance. The most critical data (like a table of items) goes first, followed by details, and then secondary insights.

## Build and Git Workflow Rules
1. **Never run `npm run build`, `git commit`, or `git push` automatically under any circumstances.**
2. The user makes changes in bulk and will explicitly tell you when they are ready to run builds or push code.
3. Even if a task seems "complete", DO NOT run these commands. Wait for the user to say "اعمل رن بيلد" or "كوميت وبوش".
4. Keep this rule strictly in mind and do not assume you should finalize code with a build/commit/push cycle unless the user's prompt explicitly requests it.

## Consultation & Discussion Rules
1. **Always Consult Before Execution on Workflow/Logic Questions**: If the user asks a question about workflows, next steps, "what should I do next?", or why something is happening (e.g., "why is it showing employees without salaries?"), you MUST act purely as an advisor first.
2. **Do Not Auto-Execute**: Discuss the proposed solution, explain the reasoning, and wait for the user to explicitly say "نفذ" (execute) or confirm the approach before you modify any files or run commands.
3. This applies even if the prompt does not contain a literal question mark, as long as the phrasing implies a conceptual question or a request for clarification.

## Post-Fix CI-First Verification & Handover Rule (الاعتماد على اختبارات GitHub CI لتوفير الوقت والتوكنز)
1. **Skip heavy local test suites & builds:** Do NOT run heavy local test suites (`npm run test:critical`, full vitest/guard sweeps, or local full builds) before pushing unless the user explicitly asks for a specific local check. Let GitHub Actions (`ci-fast` / `ci-full`) run the full test & build matrix after push, and fix any CI failure directly if it turns red.
2. **Optional Lighter-Model Handover Prompt:** When finishing a large fix in a heavy reasoning model chat (e.g., `Gemini 4 Neon` or `Claude Opus 5.5`) and the user has not yet asked to push directly, offer a concise ready-to-copy Handover Prompt for a lighter model (`Gemini 4 Carbon (Medium)` or `Gemini 4 Hydrogen (Medium)`) if they prefer to delegate the `git commit` + `git push` + CI follow-up to a fresh chat.
3. **Never touch parallel-branch files or weaken guards/invariants** when committing/pushing, and never format files listed in `backend/.prettierignore`.

## Product-First Market Discipline Rule (دستور المنتج القياسي — حظر التفصيل على مقاس عميل واحد)
1. **Design for Egypt & the Arab Market, Never One Client:** Z-Systems is a standard multi-tenant SaaS ERP built to fit the whole Egyptian and Arab market — NEVER customize, hack, or add buttons tailored to one client's undisciplined workflow.
2. **Mandatory Product-Filter Gate Before Implementing Any Client Request:** Whenever the user brings feedback, a complaint, or a feature request from a live client, you MUST first classify every item explicitly before designing or coding:
   - **✅ ميزة/إصلاح منتج عام (يخدم كل السوق في مصر والوطن العربي):** Genuine ERP product gap, real bug/flaw, or standard business workflow needed broadly across tenants.
   - **❌ خطأ تشغيلي من العميل / تفصيل على مقاسه (ممنوع تنفيذه):** Client misuse, skipped daily procedures (e.g., leaving shifts open for days), rare chaos edge cases, or shortcut buttons that bypass accounting/audit controls. Always flag these explicitly with `❌`, explain why it is a client/training issue rather than a system gap, and advise against building a button or workaround for it.
3. **Protect Simplicity & Controls:** Never weaken financial/audit controls or bloat the UI to accommodate one client's habits; prefer clear guidance/training for misuse and clean, market-wide features for real product gaps.
