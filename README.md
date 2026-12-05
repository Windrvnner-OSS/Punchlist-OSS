<h1 align="center">Punchlist</h1>

<p align="center"><b>Prototype designed to enhance the due diligence process for investment banking and credit professionals.</b><br>
Punchlist checks deal documents against general, structure, and sector-specific checklists and cites the sources that support its findings.</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#try-the-browser-demo">Try the demo</a> ·
  <a href="#install">Install</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#for-developers">For developers</a>
</p>

<p align="center">
  <img src="docs/images/overview-light.jpg" alt="A deal's Overview: the Findings, Checklist, and Q&amp;A bars; the gaps in the documents; and how much of the data room has been read" width="900">
</p>

## What it does

Add a deal and link its data room folders. Punchlist indexes the supported documents it can read and checks the deal
against the master checklist. Findings and answers can cite the supporting documents and pages. Checklist gaps show
where evidence is missing.

### Overview

See where the deal stands on one page: open findings, checklist items still to resolve, open and answered questions, documents still missing, and how much of the data room has been read.

### Findings

Findings state the problem, include citations when available, and are grouped by workstream. When a new document or
a counterparty response bears on an open finding, the finding is marked **May be out of date**. Export findings to Excel.

<p align="center">
  <img src="docs/images/findings-light.jpg" alt="The Findings page, grouped by workstream" width="900">
</p>

### Checklist

The master checklist supplies a general list and lists by structure, sector, and technology. To see the lists,
choose **Open** in the **Checklist** row in **Settings**. Use `export items --layer L [--name N] --to FILE.xlsx`
to save a checklist template with five rows for new requests after each section. Use `import items --preview` to
review the filled-in template, another supported file, or a pasted list, then
`import items --preview-handle <handle>` to apply the review. The template is read without a model.

Deal checklist results include:

- **Satisfied**, with a document citation when available
- **Flagged**, with the finding it raised
- **Gap**, with what is missing

When new documents arrive, choose **Check Again** from the **⋯** menu at the top of the deal's page.

<p align="center">
  <img src="docs/images/checklist-light.jpg" alt="The Checklist page: flagged items, gaps, and satisfied items, with a flagged item open beside the list showing its finding" width="900">
</p>

### Q&amp;A

The Q&amp;A log holds the deal team's questions to the counterparty and the responses to them. Punchlist handles logs
with 2,000 questions or more. Import and export the log spreadsheet and see which responses changed since the last
round. Punchlist can draft a response using documents or earlier responses. The team decides whether to use it.

<p align="center">
  <img src="docs/images/qa-light.jpg" alt="The Q&amp;A page with question Q3 open above a log of 2,000 questions" width="900">
</p>

### Ask and read the source

Ask in plain English about one deal or across all of them with `ask`. Punchlist searches the data room and reads the
most relevant documents. Every chat is saved: continue the latest one with `-c`, or one from `chats` with `-s <number>`.
`chats` lists the saved chats, and `chats <number>` reads one with its replies, the cited sources (document, page and
quote) and the research steps.
A pending reply shows when it is waiting for sign-in.
`chats` and `suggestions` show whether a suggestion check is running or failed, along with any saved verdict.
A finding chat shows which sent files can still be added with `add sources`.

### Dark mode

Punchlist has a native dark mode. By default it matches the Windows light or dark setting. To choose one yourself, click your name at the bottom of the sidebar (beside the gear icon) to open **Settings**, then click **Light** or **Dark** next to **Appearance**. To go back to the default, click **Match Windows**.

<p align="center">
  <img src="docs/images/dark-mode.webp" alt="The Q&amp;A page wiping from light to dark and back" width="900">
</p>

### Also included

- **Deal memo.** The `MakeDealMemo` catalog action writes a Word or PDF memo of the findings, checklist, and Q&amp;A
  to a destination path. The memo reports facts and makes no recommendation.
- **Search.** The `SearchAllDeals` and `SearchDeal` commands search deals, findings, checklist items, questions,
  and documents.
- **Drafts.** Earlier drafts of an agreement stay grouped under the latest one: `ListFamilies` and `GetDocument`
  return each draft with its date and folder. Name two files in Chat to ask what changed between them. Tracked
  changes are read directly from the Word file.
- **Restore.** Bring back deleted findings and questions, and see who deleted them and when.

## How it works

- **Shared across the team.** Deals, findings, and the Q&amp;A are stored in the Punchlist folder. OneDrive provides
  automatic folder discovery and sync. You can also select a folder manually. If two people change the same item
  at once, Punchlist keeps both versions until someone picks one.
- **The data room stays where it is.** Punchlist reads documents in linked folders in place and builds a search index
  on each PC. Files you attach directly may be copied into the shared Punchlist folder.
- **Connects to a model provider.** Punchlist supports Anthropic, OpenAI-compatible services, Cohere North, Azure
  OpenAI, Amazon Bedrock, Google Vertex AI, and custom model gateways.
- **People decide.** Checks update checklist results and can raise or flag findings. People decide when to close
  findings or questions and whether to use draft responses.

## Try the browser demo

With Node.js 22, run `npm ci` and `npm run dev`, then open the local URL printed in the terminal.
The demo uses mock services and runs without OneDrive or an AI account.

## Install

Follow these steps to build and install the Windows app.

Set the organization name (`firm.name`) and model provider in `src/control.ts`.
The Windows installer applies those settings to each PC. Personal options such as **Appearance** are in
**Settings** inside the app.

To change a control file setting, edit `src/control.ts` and build a new installer. A PC keeps the settings it was
installed with until the first launch of the new installed build. In-place updates are still to be decided (#84).

1. Create and share the Punchlist folder, as described in [Create and share the Punchlist folder](#create-and-share-the-punchlist-folder).
2. Fill in the control file (`src/control.ts`) with the organization name, model provider, and models.
3. Build the installer on a Windows PC.
4. Install Punchlist on each PC. The installer is unsigned, so the first time it runs, Windows shows **Windows protected your PC**. Click **More info**, then click **Run anyway**.
5. [Set up Punchlist on each PC](#set-up-punchlist-on-your-pc).

For details, including what each AI service needs, how to build the installer, and the checks to run after the first install, see [Windows setup requirements](docs/requirements.md).

### Create and share the Punchlist folder

Each PC on the team needs read and write access to the same Punchlist folder. For OneDrive setup, follow these
steps. For a folder outside OneDrive, give each PC access to the same folder.

1. Sign in to OneDrive on the web with the account you’ll use for Punchlist, then create a folder named `Punchlist`. To use a different name, enter it as `desktop.sharedFolder` in the control file. Every PC on the team then uses that name.
2. Share the folder with everyone on the team. Select the folder, click **Share**, enter each person's name or email address, set the permission to **Can edit**, then click **Share**. Punchlist needs edit permission to save to the folder, and OneDrive needs it to add the folder to each person's OneDrive. When someone joins the team later, share the folder with them the same way.
3. Copy the folder's link. Select the folder, click **Share**, then click **Copy link**. If OneDrive offers a
   link for people who already have access, use that option.

See Microsoft's guides for
[sharing folders](https://support.microsoft.com/en-us/office/share-files-and-folders-in-microsoft-onedrive-9fcc2f7d-de0c-4cec-93b0-a82024800c07)
and [adding shared folders to OneDrive](https://support.microsoft.com/en-US/onedrive/add-shortcuts-to-shared-folders-in-onedrive).

## Get started

### Set up Punchlist on your PC

Install Punchlist and get edit access to the team's Punchlist folder before you start. For OneDrive setup, sign in
to the OneDrive app with an account that can access the shared folder.

For OneDrive, use your sharing invitation and choose **Add shortcut to My files**. Wait for the folder
to appear in File Explorer before connecting it on the PC.

The catalog provides `SignIn` for sign-in and `TeamFolder` to inspect or change the folder in use.
Punchlist remembers the connected folder. The desktop window does not have setup forms for these actions.

On Windows, the app still checks whether OneDrive is running. With OneDrive closed, a reachable NAS folder can
show as out of sync and shared checks can pause on that PC. Full NAS and SMB support is tracked in #111.

### Work on a deal

1. **Add a deal.** The desktop window can join existing deals through **+** but does not create deals.
   The hosted command catalog creates deals with `CreateDeal` and adds data-room paths with `AddFolders`.
   Use `ScanDealFolder` to preview paths before saving. To recover a missing path, use `LocateDealFolder` to find
   a local copy and `UseLocatedFolders` to apply it. The CLI commands are `add deals`, `add folders`, and
   `locate folders`. Relative data-room folder paths are resolved from the directory where you run the command.
2. **Wait for indexing to finish.** The Overview shows each folder's progress. When indexing finishes, Punchlist runs its first check and fills in the findings and the checklist.
3. **Work through the deal.** Review the findings, close the checklist's gaps, and import the Q&amp;A log.
4. **Bring in the team.** Ask each team member to click **+** above the deal list, then click **Add** next to the deal.

## For developers

- [Development](docs/development.md): building, running, and testing
- [Architecture](docs/architecture.md): how the app is put together
- [Decisions](docs/decisions.md): the decisions behind it
- [Design](docs/design.md): how it looks
- The repository's **Issues** tab tracks bugs and planned work.

## License

Punchlist's original code and documentation are available under the [MIT License](LICENSE). Third-party materials
retain their own license terms.
