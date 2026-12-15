# Requirements

Punchlist runs on Node.js 22 with LibreOffice, on Windows x64 or Linux. macOS is not supported.

- The Windows offline meaning worker needs the x64 [Visual C++ runtime][vc-runtime].
- You need a writable local app directory and a writable shared Punchlist folder.
- The program includes the two meaning search models, about 145 MB, so search by meaning works offline on the PC
  with nothing to install.

Settings live in the control file, `src/control.ts`, which describes each setting and its allowed range.

- Rebuild the program after you change a setting.
- A newly started host picks up the new settings.
- If a value is outside its range, the app stops and names the setting.

## 1. Model service

The app talks to its model service through one interface, `ModelService` in `src/backend/service.ts`. The rest of the
app works the same whichever provider sits behind it. The `models.service` setting picks the provider.

Every provider serves three tiers of model:

- Fast, for sorting and search.
- Standard, for answers and drafts.
- Thorough, a fallback after Standard fails twice on automated checks, and an option in chat when enabled.

The control file sets which model serves each tier. Screens call the service by the name in `names.service`
("Intelligence" by default). CLI output, errors and logs name the provider and the model.

| Provider | `models.service` | API and sign-in |
| --- | --- | --- |
| OpenAI-compatible | `'openai'` | Responses or Chat Completions API, with an API key. |
| Custom model gateway | `'gateway'` | OpenAI-compatible, with OAuth or an API key. |
| Azure OpenAI | `'azure'` | Responses API, with Microsoft Entra ID or a resource key. |
| Amazon Bedrock | `'bedrock'` | Claude on Bedrock Runtime, with IAM Identity Center or a Bedrock API key. |
| Google Vertex AI | `'vertex'` | Claude publisher models, with Google OAuth or a bound API key. |
| ChatGPT account | `'chatgpt'` | Responses API on the person's ChatGPT plan, with account sign-in only (no API key). |
| Anthropic (Claude API) | `'claude'` | Messages API, with an API key. |
| North (Cohere) | `'north'` | North API, with a developer token or configured account sign-in. |

Tests with stand-in services cover each route. An opt-in live smoke check covers sign-in, model discovery, file
upload, a question about that file, and cleanup. It runs on OpenAI-compatible, Anthropic, or North. The broader live
end-to-end suite uses Anthropic. See [Development](development.md#test-and-check).

### Sign-in

- `signIn.apiKey` turns on the key prompt.
- `signIn.sso` turns on account authorization, for providers that offer it.
- `punchlist login` signs in. With the key method on, it takes a key from a hidden prompt or from stdin.
- `punchlist login --sso` picks account authorization explicitly, when it is enabled.
- Access tokens, pasted keys, and North and Vertex AI account state are kept in memory only.
- The ChatGPT account sign-in is the exception. It is saved in this PC's own app folder, so a restart signs in again
  by itself. `punchlist login --logout` removes it.
- A refused or expired credential needs renewal or a new sign-in.
- A permission refusal (403) fails only that call. The Bedrock section lists the 403 credential errors that sign you
  out.

OAuth for a custom model gateway or Azure OpenAI works like this:

- Register a public native client for authorization code with PKCE (S256).
- Use `http://127.0.0.1` as the loopback redirect, with an ephemeral port. Microsoft Entra uses `http://localhost`.
- The browser returns a one-time code to the app on the same PC.
- The app keeps the token until it expires. Run `punchlist login` again when it needs fresh authorization.

Google Vertex AI uses Google's installed-app flow (authorization code with PKCE S256, a `http://127.0.0.1` loopback
redirect, and a client secret only when `signIn.clientSecret` is set). Google returns a refresh token, which the host
keeps in memory only and uses to renew the access token when it expires. A code exchange Google answers with 408, 429 or
5xx, or does not answer, is sent again, as is a renewal. Use `punchlist login --sso`, `--callback` and `--status` as for
North. A refresh token Google refuses starts a new approval attempt; a restart of the host asks for a new approval.

Bedrock uses the IAM Identity Center device authorization flow instead.

### Limits and retries

- Every connector asks for at most `limits.outputTokens` output tokens per call (32,000 by default).
- The app sizes the parts of a request it can count to fit `limits.inputTokens` (180,000 by default).
- Where the service reports a smaller limit for a model, as North's model list does, the app uses that limit.
- Set both values to what your models allow.

When a reply is cut off at the length limit, the app asks again in smaller parts, or once more for a shorter reply.
When a request is refused as too long, it asks again with fewer tracked changes listed, then with fewer documents.
See "AI and models" in [decisions.md](decisions.md).

On every connector, one request may take up to `timings.modelCall` (10 minutes). After that it counts as unreachable.

### OpenAI (or an OpenAI-compatible server)

The connector speaks the OpenAI-compatible API. It can also reach an organization's own models behind a compatible
server.

- **Account:** An OpenAI organization and project. Create a standard API key on the organization's API keys page.
  Rate limits apply per organization and project, not per user.
- **Sign-in:** Paste an API key at the `punchlist login` prompt. The app sends it as `Authorization: Bearer <key>`.
  - A 401 means the key was refused. Sign in again with `punchlist login` before retrying.
  - A 403 fails the call without signing out.
- **Endpoints:** The API root comes from `models.address` (`https://api.openai.com/v1` for OpenAI).
  - `POST /responses` by default, or `POST /chat/completions` when `models.api` is `'chat'`.
  - A reply may carry several tool calls (`parallel_tool_calls` defaults to true). The app answers each call id with its
    own `function_call_output` item, or its own `tool` message on `/chat/completions`.
  - `GET /responses/{id}` to recover the tool calls of a stored chat response when a conversation resumes.
  - `GET /models` to check a pasted key. If the endpoint returns 404, the app accepts the key unchecked.
  - `POST /files` with purpose `user_data` to upload, `GET /files?purpose=user_data` to list, and
    `DELETE /files/{id}` to remove an uploaded file.
- **Conversations and files:**
  - Responses chats continue by `previous_response_id`. The service stores those responses for 30 days by default.
  - Other Responses calls use `store: false`.
  - Chat Completions accepts PDFs by file ID. The app sends other documents as text in the message.
- **Models:** Set `models.fast`, `models.standard`, and `models.thorough` to model IDs from the selected endpoint.
  Each tier needs an ID.
- **Limits:**
  - Files must be under 50 MB, with 50 MB total per request.
  - Set the app's per-file guard with [`limits.fileMB`](../src/control.ts) (default 50 MiB).
  - A call carries up to `limits.docsPerCall` (8) documents, so several large PDFs can exceed the request limit.
  - The usage tier sets the request and token rates and the spending limits. Free, Build, Launch, and Grow cap
    monthly spending at $100, $500, $5,000, and $200,000.
  - The app sends `limits.outputTokens` as `max_output_tokens`, or for Chat Completions as
    `max_completion_tokens` (OpenAI, Azure) or `max_tokens` (a gateway).
  - A Responses reply with `incomplete_details.reason` `max_output_tokens`, or a Chat Completions reply with reason
    `length`, counts as cut off. Any other incomplete reason, and the statuses `queued`, `in_progress` and `cancelled`,
    fail with the status or reason named. A failed response keeps its `error.code`.
  - A failed HTTP call keeps the whole body the provider sent as the error's cause (Azure's `innererror` included).
  - A refusal, `content_filter`, or an Azure prompt-filter 400 with code `content_filter` counts as a decline. The
    error names the reason (`incomplete: content_filter` or `finish_reason`), the refusal text and the choice's
    `content_filter_results`; a reply with no choice keeps `prompt_filter_results`. A cut-off names its reason.
- **Retries:**
  - A busy response (408, 429, or 500 and up) is retried `limits.aiRetries` times (default 2).
  - Each retry waits for a numeric `Retry-After` of up to a minute. Without one, it waits `timings.aiRetryWait`
    (2 seconds by default), then twice that.
  - Reads, deletes, and inference requests that do not continue a stored response use the same retry budget when
    the connection drops, even while a successful reply is arriving.
  - Creating a file, or continuing a stored response, is retried after a connection failure only if the request
    never connected.
  - A timeout or a used-up retry budget counts as unreachable.
- **Control file:**

| Setting | Value |
| --- | --- |
| `models.service` | `'openai'` |
| `models.address` | The API root, such as `https://api.openai.com/v1`. Required, and HTTPS only: a server on plain HTTP stops the app at startup. |
| `models.api` | `'responses'` (the default) or `'chat'`. |
| `models.fast`, `models.standard`, `models.thorough` | The server's names for the three models. The defaults are Claude models, so change them. |
| `signIn.apiKey` | Must be on. |

### Anthropic (Claude API)

- **Account:** An organization in the Claude Console, with API keys created on its API keys page. Workspaces keep keys
  and spending separate.
  - Create the key for a single workspace.
  - A key that is not tied to one workspace needs an `anthropic-workspace-id` header. The app does not send it.
- **Sign-in:** Paste an API key at the `punchlist login` prompt.
  - Requests carry it as `Authorization: Bearer <key>` with an `anthropic-version` header.
  - When the service returns 401, calls wait for the person to sign in again.
  - Opt-in live tests use `PUNCHLIST_AI_KEY`.
- **Endpoints:** Requests go to `https://api.anthropic.com`.
  - `POST /v1/messages` for inference, with uploaded documents referenced by file ID.
  - `GET /v1/models` (one model) to check a pasted key.
  - `POST /v1/files` to upload, `GET /v1/files` to list, and `DELETE /v1/files/{id}` to remove an uploaded file.
- **Files:**
  - The Files API takes PDFs and plain text as documents.
  - LibreOffice converts Word and PowerPoint files to PDF, and spreadsheets to text, before sending.
  - The file limit is 500 MB, with 1 TB of storage per organization.
  - Files stay until deleted or until they expire. They are not eligible for zero data retention.
- **Models:** Set `models.fast`, `models.standard`, and `models.thorough` to Anthropic API model IDs.
  - The connector uses the three configured IDs and has no model defaults of its own.
  - Only the live tests send every tier to the configured `models.fast` ID.
    `PUNCHLIST_LIVE_ROUTING=1` gives them the three configured tiers.
- **Limits:**
  - The usage tier and model class set the request and token rates.
  - The monthly spending cap is $500 for Start, $1,000 for Build, $200,000 for Scale, and unlimited for Custom.
    Once you hit it, calls fail until it resets.
  - A rate-limit 429 may carry `Retry-After`.
  - The Messages API limits requests to 128 MB.
  - The app sends `limits.outputTokens` as `max_tokens`, or the model's own `max_tokens` from the models list when
    that is smaller.
  - With tools the app sends `tool_choice: auto`: `any` and `tool` are a 400 on Opus 5.5 and Sonnet 5.5.
  - A reply may carry several `tool_use` blocks. The app answers all of them with `tool_result` blocks in one user
    message, in call order. The result of a tool that threw has `is_error` set to true.
  - A failed call keeps the `request-id` header. A refusal and a cut-off name the `stop_reason`, and a refusal keeps
    `stop_details`. A 400 saying the organization's own usage limit was reached counts as a spend cap.
  - A reply with `stop_reason` set to `max_tokens` or `model_context_window_exceeded` counts as cut off.
  - A reply with `stop_reason: refusal` counts as a decline.
- **Retries:**
  - A timeout counts as unreachable after one attempt.
  - The SDK retries a dropped inference, read, or delete, including a drop while a successful reply is arriving.
  - It retries a file creation after a connection failure only if the request never connected.
  - A rate limit, overload, or server error that outlasts the SDK's retry budget (`limits.aiRetries`, default 2)
    counts as unreachable, so the check continues later.
- **Control file:**

| Setting | Value |
| --- | --- |
| `models.service` | `'claude'` |
| `models.fast`, `models.standard`, `models.thorough` | The API IDs of the fast, standard, and thorough models (see **Models** above for tier routing). |
| `signIn.apiKey` | Must be on. |

### Custom model gateway

The gateway uses the OpenAI-compatible connector.

- **Account and sign-in:**
  - For OAuth, register a public native client with the identity provider configured for the gateway. Grant it the
    gateway's inference audience and the required scopes. The gateway accepts the resulting bearer access token.
  - For API key sign-in, use a key issued by the gateway.
  - Both send an `Authorization: Bearer` header.
  - The OAuth token response gives the lifetime in `expires_in`.
- **Endpoints and files:**
  - The app calls `/chat/completions` or `/responses`.
  - It checks a pasted key with `GET /models`, where the gateway offers it.
  - For PDF analysis, the gateway must support the compatible `/files` operations and accept file IDs in inference
    requests.
  - Chat Completions sends plain text and converted spreadsheets inline.
- **Models and limits:** Use the IDs the gateway exposes. Set the input and output limits to fit the deployed models
  and the gateway's request limits.

| Setting | Value |
| --- | --- |
| `models.service` | `'gateway'` |
| `models.address` | Required HTTPS API root, such as `https://models.example.com/v1`. |
| `models.api` | `'chat'` or `'responses'`. |
| `gateway.authorize`, `gateway.token` | HTTPS OAuth authorization and token endpoints. Required for single sign-on. |
| `signIn.clientId`, `gateway.scope` | Public client ID and space-separated gateway access scopes. Required for single sign-on. |
| `models.fast`, `models.standard`, `models.thorough` | Model IDs for the three tiers. The defaults are Claude models, so change them. |
| `signIn.sso`, `signIn.apiKey` | Which methods the app offers. |

### Azure OpenAI

- **Account and sign-in:**
  - Set up an Azure OpenAI resource, deploy the three model tiers, and give users the Cognitive Services OpenAI User
    role.
  - Register a public Microsoft Entra application in that tenant. Configure the `http://localhost` loopback redirect
    under Mobile and desktop applications. Entra matches that redirect across ephemeral ports.
  - The app requests `https://ai.azure.com/.default` and sends the access token as
    `Authorization: Bearer`.
  - Entra access tokens typically last 60 to 90 minutes. Punchlist uses the lifetime Entra returns and
    reauthorizes through the browser.
  - Pasted resource keys are sent in `api-key`.
- **Endpoints and files:**
  - The connector uses `POST /responses` and `GET /models` under `/openai/v1`.
  - It sends PDFs inline as base64 data URLs. Text and converted spreadsheets go as input text.
  - Chat responses use Azure's stored response IDs.
- **Models and limits:** Set the deployment name for each tier. For document work, use vision-capable deployments
  that support both Responses and PDF inputs. Set the input and output limits for those deployments.
- **Retries:**
  - A 401 refuses the credential.
  - A 403 denies access without clearing the sign-in.
  - For a busy response, a valid `retry-after-ms` takes precedence over `Retry-After`.

| Setting | Value |
| --- | --- |
| `models.service` | `'azure'` |
| `models.address` | Required HTTPS Responses API root, such as `https://RESOURCE.openai.azure.com/openai/v1`. |
| `azure.tenant`, `signIn.clientId` | Entra directory and public application IDs. Required for single sign-on. |
| `models.fast`, `models.standard`, `models.thorough` | Azure deployment names for the three tiers. The defaults are Claude models, so change them. |
| `signIn.sso`, `signIn.apiKey` | Which methods the app offers. |

### Amazon Bedrock

- **Account and sign-in:**
  - Give users an IAM Identity Center assignment in the configured AWS account and permission set.
  - Grant that role `bedrock:InvokeModel` for the chosen models.
  - Punchlist registers a public OIDC client, opens the device approval page in the browser, and polls until it
    receives an IAM Identity Center access token.
  - It exchanges that token for the configured account's temporary role credentials with `GetRoleCredentials`.
  - It signs each inference request with SigV4 for `bedrock`, and puts the session token in `X-Amz-Security-Token`.
  - It signs in again when the AWS role credentials expire. The AWS permission set controls the role duration, one
    hour by default.
  - A pasted Bedrock API key goes in the `Authorization: Bearer` header.
- **403 errors:**
  - A Bedrock 403 signs you out only for `ExpiredToken`, `UnrecognizedClient`, `InvalidClientTokenId`,
    `MissingAuthenticationToken`, or `IncompleteSignature` (with or without `Exception`), or
    `InvalidSignatureException`.
  - The error type comes from the header or the structured body. A `code` field in the body counts only on a 400.
  - `AccessDeniedException` and other 403s fail only the call, except `MPAgreementBeingCreated` (a Marketplace
    subscription still being created): the call is asked again after 15 minutes, as Bedrock's troubleshooting page says.
    The page's other Marketplace 403 rows name no error type, so they are not matched.
- **Endpoints and files:**
  - On Bedrock Runtime, `POST /model/{modelId}/invoke` sends Claude Messages with
    `anthropic_version: bedrock-2023-05-31`.
  - PDFs go as complete base64 documents. Text and converted spreadsheets go inline.
  - A pasted key is checked without inference, at `POST /model/{modelId}/count-tokens`. Give the key permission for
    `bedrock:CountTokens`, and use an in-Region Claude model that supports it.
  - If all inference tiers use cross-Region profiles, set an in-Region `bedrock.probeModel` for key verification.
- **Models and limits:**
  - Use Claude Messages model IDs, or inference profile IDs, available in the selected Region.
  - Choose PDF-capable models for document work.
  - The InvokeModel API reference gives a maximum body length of 25,000,000.
  - Inline base64 adds about one third to the PDF size. Set document and token limits for the selected models.

| Setting | Value |
| --- | --- |
| `models.service` | `'bedrock'` |
| `models.address`, `bedrock.region` | Required HTTPS Runtime origin and signing Region, such as `https://bedrock-runtime.us-east-1.amazonaws.com` and `us-east-1`. |
| `bedrock.ssoRegion`, `bedrock.startUrl` | IAM Identity Center Region and AWS access portal URL. Required for single sign-on. |
| `bedrock.account`, `bedrock.role` | AWS account ID and permission set role. Required for single sign-on. |
| `models.fast`, `models.standard`, `models.thorough` | Claude model or inference profile IDs for the three tiers. Change them to the ones you can use. |
| `bedrock.probeModel` | Optional in-Region Claude model for checking a pasted key. Defaults to the standard tier. |
| `signIn.sso`, `signIn.apiKey` | Which methods the app offers. |

### Google Vertex AI

- **Account and sign-in:**
  - Enable the Vertex AI API and the Claude models in the project.
  - Grant model prediction access to the users. When you offer keys, also grant it to the service account bound to
    the key.
  - Create a Google OAuth Desktop app client and grant it the `cloud-platform` scope.
  - The app sends the Google OAuth access token in `Authorization: Bearer`. The token normally lasts an hour.
    Punchlist renews it from the refresh token Google returned when the lifetime ends.
  - The API key method uses a service-account-bound Google Cloud authorization key restricted to the Vertex AI API.
    It is sent in `x-goog-api-key`.
- **Endpoints and files:**
  - The app calls the Claude publisher model with `POST /{model}:rawPredict` and
    `anthropic_version: vertex-2023-10-16`.
  - PDFs go as complete base64 documents. Text and converted spreadsheets go inline.
  - The app checks a pasted key with a `POST /count-tokens:rawPredict` call. Token counting is offered in `global`,
    `us`, `eu` and `asia-southeast1` only, so the check for any other location calls `global`.
  - Anthropic's Claude on Vertex AI page says regional endpoints serve Claude Sonnet 4.6 and earlier models only, and
    that newer models need a global or multi-region endpoint. The default tiers are newer, so use location `global`,
    `us` or `eu`. The app does not tell model generations apart; Google's own refusal is kept as it is.
  - When you offer keys, choose a supported location and a standard model that supports token counting.
  - If the project allowlists publisher models, allow the token-count endpoint too.
- **Models and limits:** Use Claude model IDs available in the project and location. Choose PDF-capable models for
  document work. Set the input and output limits for those models and the project's capacity.

| Setting | Value |
| --- | --- |
| `models.service` | `'vertex'` |
| `models.address` | Required HTTPS publisher root. For global, use `https://aiplatform.googleapis.com/v1/projects/PROJECT/locations/global/publishers/anthropic/models`. |
| `signIn.clientId` | Google Desktop app OAuth client ID. Required for single sign-on. |
| `signIn.clientSecret` | The secret Google issued with that Desktop client. Optional; sent only when set. |
| `models.fast`, `models.standard`, `models.thorough` | Claude publisher model IDs for the three tiers. Change them to the ones you can use. |
| `signIn.sso`, `signIn.apiKey` | Which methods the app offers. |

### ChatGPT account

- **Account:** A ChatGPT Plus or Pro plan. OpenAI offers the option to use your ChatGPT plan in other apps only with
  Plus and Pro.
  - Calls count toward the plan's own limits.
- **Sign-in:** Single sign-on only: `signIn.sso` on and `signIn.apiKey` off.
  - The host registers itself, then signs in with authorization code and PKCE (S256).
  - It asks for the scopes `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`.
  - The callback is `http://127.0.0.1:1455/auth/callback`, or another free port.
  - It checks the ID token's signature, issuer, audience, expiry, not-before time and nonce. It requires that the
    person allowed plan usage.
  - Run `punchlist login --sso` and open the link it prints.
  - If the loopback callback cannot reach the host, paste the browser's final address into
    `punchlist login --callback`.
  - Check progress with `punchlist login --status`.
  - A refused refresh token starts a new approval attempt with the same client while the host is running.
- **Endpoints:** `POST https://api.openai.com/v1/responses`. The address is fixed in code, not a setting.
  - Requests use `store: false` and `stream: true`.
  - Each request carries the whole conversation and any documents inline in `input`.
  - The service keeps nothing.
  - Tools are declared natively; each call and its result travel as `function_call` and `function_call_output`
    items, with the model's reasoning items returned beside them. The app sends `parallel_tool_calls: true` and answers
    every call id of a turn with its own output. If the service refuses tools or their results, the app steps down to
    calling tools in the reply text, in a new conversation.
  - It takes none of the sampling or length fields.
  - A reply counts only when its stream ends with the completed event.
- **Models:** `models.fast`, `models.standard` and `models.thorough` are model slugs. The account must list each one
  in `GET https://api.openai.com/v1/models`. Punchlist reports a configured slug the account does not offer.
- **Limits:** A usage limit pauses calls through the same wait as an unreachable service. The sign-in stays.

| Setting | Value |
| --- | --- |
| `models.service` | `'chatgpt'` |
| `signIn.sso`, `signIn.apiKey` | `true`, `false` |
| `models.fast`, `models.standard`, `models.thorough` | Model slugs for the three tiers, such as `gpt-6-luna`, `gpt-6.1-terra` and `gpt-6.2-sol`. |

### North (Cohere)

- **Account:** A North instance, and a North account for each person with access to all three models the app uses.
  - When model role-based access control (RBAC) is on, which is the default, an administrator grants access under
    **Admin > Models**.
- **Sign-in:**
  - With `signIn.apiKey` enabled, paste a developer token from the instance's `/developer` page into
    `punchlist login`.
  - For `punchlist login --sso`, register a public OAuth client in North with redirect URI
    `http://127.0.0.1:8765/callback`. Enable `signIn.sso` and set `signIn.clientId`.
  - Grant the client's scopes in North. Include `offline_access` for renewal, which the app requests.
  - North's flow is authorization code with PKCE.
  - If loopback cannot reach the host, submit the final browser address through `punchlist login --callback`.
- **Endpoints:** The API root is `<models.address>/api`.
  The app uses these endpoints.
  - `POST /v1/chat` with `stream: false`, the model name, and document IDs in `file_ids`.
  - `POST /v1/files` to upload a file, then `GET /v1/files/{id}` until its `status` is `processed` (an `error` status
    fails the upload).
  - `GET /v1/files` to list the app's files, and
    `DELETE /v1/files/{id}` to remove one.
  - `GET /v1/users/me` for the person's name, and to check a pasted
    token before accepting it.
  - `GET /v2/models` to list models.

  If polling a newly uploaded file fails, the app tries to delete that upload before it reports the failure.

  Spreadsheets go to North as the original file. North's supported-files page lists XLS, XLSX, XLSM, XLTX, XLTM, ODS
  and CSV, not XLSB, so an .xlsb is converted to .xlsx with LibreOffice before upload. North's page also says questions
  about spreadsheet files need North's data interpreter (its successor is the code sandbox) enabled, and North's Chat
  reference says a call that lists `tools` does not use the agent's tools. So with native tool calls the tool must be
  named in `north.hostedTools` (`npm run ai:check -- north` lists the registry names); North's reference gives no name.

  File names sent to North keep every Latin-alphabet character. North's My files page says file name encoding is
  supported only for Latin-alphabet names, so only letters of other alphabets become an underscore. The app keeps
  the original name.

  A chat that starts a conversation sends `visibility: "hidden"`: North's Chat reference says this is for background
  interactions, which stay out of the person's chat history. A chat that continues a conversation answered 404
  is checked with `GET /v1/conversations/{id}`, which returns the conversation and answers 404 "Resource not found"
  otherwise: that 404 is taken as gone. The references name no error code for it, so none is matched.

  Use an endpoint that accepts the bearer token directly.
- **Models:** Set `models.fast`, `models.standard`, and `models.thorough` to API model identifiers from your
  instance's model list. Use the `name` field from `/v2/models`. Punchlist checks these identifiers when it
  connects.
- **Limits:**
  - North accepts an optional `max_tokens`. North documents no default or maximum for it.
  - The app sends `limits.outputTokens`, or the model's own `max_tokens` from `/v2/models` when that is smaller.
    North's model list gives `max_tokens` as the model's maximum output tokens.
  - A reply ending with `finish_reason: MAX_TOKENS` counts as cut off. The error names `MAX_TOKENS` and keeps the
    reply's `error` (code, message and context). A failed HTTP call keeps the body's `error_type`, `request_id`,
    `trace_id` and `details` in its message.
  - North's My files has a 100MB limit across all files. A file can be up to 50 MB, subject to the organization's
    configured limit. Administrators set total storage and file count per user.
  - Set the app's per-file guard with [`limits.fileMB`](../src/control.ts) (default 50 MiB).
  - The app's separate `limits.storedFiles` limit counts files, not their size, so North's own limits may be reached
    first.
- **Retries:**
  - North documents only `rate_limit_error` (429) and `overloaded_error` (503) as retryable. Those are tried up to
    `limits.busyTries` times in all (default 3). Any other status, `internal_error` (500) included, and any reply
    marked `is_retryable: false` is not retried.
  - Each one-off chat is stored by North, so the app deletes it with `DELETE /v1/conversations/{id}` after the reply.
    A call that named stored files is left, because the app names those files again in later calls. The delete is one
    request sent after the answer, with no sign-in wait or retry; a failed delete is noted with the provider's code and
    explanation and never fails the answer.
  - A chat that does not finish names its finish reason with the reply's `error_code`, message and `context`. A file
    delete receipt saying `deleted: false` is an error.
  - The app honors a numeric `Retry-After`, or North's reported wait, up to a minute.
  - With no guidance, it waits `timings.aiRetryWait` (2 seconds by default), and doubles the wait after each retry,
    up to a minute.
  - A dropped read, delete, or inference request that does not continue a stored conversation is retried up to
    `limits.dropTries` more times.
- **Control file:**

| Setting | Value |
| --- | --- |
| `models.service` | `'north'` |
| `models.address` | The instance's address, such as `https://north.example.com` (HTTPS, host only). Required. |
| `models.fast`, `models.standard`, `models.thorough` | The instance's API model identifiers for Fast, Standard, and Thorough. All three are required. |
| `north.hostedTools` | North's own tools, sent with native tool calls. `npm run ai:check -- north` lists them. |
| `signIn.sso`, `signIn.apiKey` | Which ways to sign in the app offers. |
| `blackline.pipeline` | `'A'` for a model that may not see a blackline's strikethrough and colors, or `'B'` for one that does. |

### Settings for every provider

The app keeps about `limits.storedFiles` (500 by default) of its own files and removes the least recently used.
A file the job was given that the service no longer lists, when a call that still sends it is answered 404, is read
again from where it came from, uploaded again, and the call repeated once. The store can briefly hold more than the
limit while that file is put back.

- Uploaded files live in the provider's file store. If a successful delete reply is empty or has unreadable JSON,
  the app retrieves the file by ID. It treats HTTP 404 on that lookup as meaning the file is gone.
  Any other outcome follows the delete retry policy.
- Documents sent inline are cached in the app instead.
- Other files in a provider's store are left alone.

| Setting | Value |
| --- | --- |
| `names.service` | The name screens and exports use for the model service (default "Intelligence"). |
| `names.aiContent` | The label that marks text the model wrote (default "AI"). |
| `models.fast`, `models.standard`, `models.thorough` | The model names for the three tiers, the same settings for every provider. They default to Claude Haiku, Sonnet and Opus; any other service needs its own names set. |
| `models.address` | The API root for North, OpenAI-compatible servers, gateways, Azure, Bedrock and Vertex AI; not used by Claude or a ChatGPT account. |
| `models.api` | `'responses'` (the default) or `'chat'` for an OpenAI-compatible server or gateway; the other providers ignore it. |
| `signIn.clientId` | The public OAuth client ID for gateway, Azure, Vertex AI and North single sign-on. |
| `signIn.clientSecret` | The client secret issued with the Vertex AI Desktop client; sent only when set. |
| `models.fastEffort`, `models.standardEffort`, `models.thoroughEffort` | The reasoning effort for each tier's model, like `low`, `medium` or `high`, as the service names it. Blank sends none. Sent by direct Claude, Bedrock and Vertex AI (`output_config.effort`) and by OpenAI-compatible servers, a gateway, Azure OpenAI and a ChatGPT account (`reasoning.effort`; `reasoning_effort` on chat completions). North has `north.thinking` and `north.thinkingTokenBudget` instead. |
| `north.thinking`, `north.thinkingTokenBudget` | North's Chat request `thinking`: `'enabled'` or `'disabled'`, and the most tokens the model may spend thinking. Blank and 0 send none. |
| `models.toolCalls` | How the chat agent calls its tools: `'native'` (the default) or `'inline'`. |
| `picker.fast`, `picker.standard`, `picker.thorough` | Which tiers `model` offers. At least one must be on. |
| `limits.modelAtOnce` | Separate caps on concurrent model jobs and provider calls (default 4 each). Busy replies reduce both caps. |
| `limits.outputTokens` | Most tokens one reply may hold (default 32,000); not above what the models allow. |
| `limits.inputTokens` | The most tokens one request may send, documents included (default 180,000). Keep it below the models' context window, less the output limit. The app does not check this. |
| `debug.failureLog` | Keep a debugging log on this PC with the error text reported by model calls (default on). Read it with `failures`. |
| `debug.failureLogBytes` | Most the failure log holds, in UTF-8 bytes (default 20,000,000). The oldest files go first. |
| `debug.callLog` | Keep model call details and rejected replies on this PC (default on). Read them with `calls`. |
| `debug.callLogBytes` | Most the model call log holds, in bytes (default 20,000,000). The oldest files go first. |
| `debug.usageLog` | Keep the token usage log on this PC (default on). Read it with `usage`. |
| `debug.usageLogBytes` | Most the usage log holds, in bytes (default 20,000,000). The oldest files go first. |
| `debug.hostLogBytes` | Most the log files of ended hosts hold, in bytes (default 20,000,000). Oldest go first. |
| `timings.hostStart` | Launcher wait before ending a host (5 minutes, plus `timings.hostHello`). |
| `timings.hostStopGrace` | Time past `timings.modelWait` a stopping host gives running work before exit (30 seconds). |
| `limits.fingerprintBytes` | Most the file fingerprint cache holds, in bytes (default 100,000,000). The oldest go first. |
| `limits.meaningCacheBytes` | Total bytes of document vectors cached for meaning search (402,653,184, minimum 0). |
| `limits.meaningCacheDocumentBytes` | Vector bytes cached per document (8,388,608, minimum 0). |
| `limits.meaningIngestBatch` | Meaning search windows per acknowledgment (256, minimum 1). |
| `limits.convertedWorkbooksKept` | Workbook conversions kept per reader (2, minimum 1). |
| `limits.searchMemoMax` | Deal search memos allowed before trimming (50, minimum 1). |
| `limits.searchMemoKept` | Deal search memos kept after trimming (25, minimum 1, at most `limits.searchMemoMax`). |
| `limits.briefCacheMax` | Deal briefs allowed before trimming (100, minimum 1). |
| `limits.briefCacheKept` | Deal briefs kept after trimming (50, minimum 1, at most `limits.briefCacheMax`). |
| `limits.trackedChangesKept` | Document change listings kept for repeat reads (50, minimum 0). |
| `limits.workstreamReplyTokens` | Estimated reply tokens per workstream item for sizing requests (16, minimum 1). |
| `limits.journalSlack` | Extra journal entries allowed before pruning eligible entries (50, minimum 0). |
| `limits.folderWatchFailedPolls` | Consecutive poll failures before giving up a folder look (30, minimum 1). |
| `timings.busyFileWaits` | Successive waits before busy-file retries (default `[25, 50, 100, 200, 300, 400]` ms). |
| `timings.busyFileRest` | Time a still-busy file is tried only once per access (10,000 ms, minimum 0). |
| `timings.heldSaveSettle` | Local observation before releasing a judged old incomplete save (900,000 ms, minimum 0). |
| `timings.draftGiveUp` | Local observation before giving up another PC's draft (900,000 ms, minimum 1). |
| `timings.folderWatchStuck` | Time a folder look follows a scan without progress (600,000 ms, minimum 1). |
| `timings.attachmentGrace` | Time a send can wait for attachments to sync (600,000 ms, minimum 0). |
| `timings.attachmentRetry` | Wait before retrying an attachment carry (30,000 ms, minimum 1). |
| `timings.bootRetry` | Wait before an offline probe or failed startup read retry (10,000 ms, minimum 1). |
| `timings.recoveredDealRetry` | Wait before retrying a recovered deal copy (30,000 ms, minimum 1). |

Busy-file waits are whole milliseconds from 1 through 2,147,483,647 per delay, used in the order given.
Synchronous file access blocks during these waits, while asynchronous hashing yields. An empty list makes
one attempt, with no retries and no rest. Draft, attachment, boot, and recovered-deal retry timers also
have a maximum of 2,147,483,647 ms. Elapsed-only timings have a maximum of 8,640,000,000,000,000 ms.

Vector rows outside the cache budgets are streamed rather than skipped. Workbook conversions, change listings,
search memos, and deal briefs are rebuilt from their sources when needed. Memo and brief caches trim oldest
insertions only after exceeding their triggers. Giving up a folder look does not cancel indexing.

`timings.hostStart` must exceed twice `timings.modelWait` so both start-up model requests can time out
without the launcher ending the host.

## 2. Name and defaults

Set these in the control file:

- **Name:** `firm.name` is the name Punchlist puts on questions you submit, responses you give, and deal memos.
  Set it before you build. If you leave the default, the app uses `[firm name]` (#635).
- **Workstreams** (optional): `firm.workstreams` lists the workstreams for findings and questions. The default list
  has 15 entries. Each name may appear once and may be up to 40 characters.
- **Memo colors** (optional): `colors.neutral` sets the neutral hue for paper and ink. `colors.red` sets the High
  risk hue. Use `#rrggbb` values, and rebuild after editing them.

## 3. Build and connect

1. Install Node.js 22. LibreOffice is used from the copy bundled in the install home when there is one. Otherwise
   install LibreOffice at its standard path (on Windows `C:\Program Files\LibreOffice`) or put `soffice` on PATH.
   On Linux `setpriv` (util-linux 2.33 or later: Debian 10, Ubuntu 20.04, RHEL 9) must be installed; it ends
   LibreOffice when the app ends.
2. Set `firm.name` and the model configuration in `src/control.ts`.
3. Run `npm ci`, then `npm run cli:build`.
4. Run `npm install -g .` to put the `punchlist` command on your PATH, then `punchlist --help` to check the build.
   Without the install, `node dist-cli/punchlist.mjs` runs the same program.
5. Run `punchlist login`.
6. Run `punchlist team` to see what folder discovery found. Connect with `punchlist team --folder <absolute-path>`.
   - First setup accepts an empty folder, or creates a missing one.
   - A replacement folder must already contain Punchlist records.
7. Run `punchlist deals` to check that the shared folder is readable.

See [Development](development.md) for the test suite and the Office components it needs.

[vc-runtime]: https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist
