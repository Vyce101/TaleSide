# Changelog

## Unreleased

### Added

- TaleSide's browser UI opens on Recent Tales. Open a World to resume its latest Tale or start a new chat that saves on the first message.
- Create Worlds with a name and optional cropped artwork or TXT, Markdown, HTML, and EPUB books. Rename Worlds and edit artwork at any time. Add, rename, reorder, and remove books while indexing is idle.
- Pause or clear indexing from the World sidebar to abort active requests immediately. Resume from saved progress, or clear the index while keeping books and Tales. Chat unlocks as soon as the first passage is ready.
- Book processing that keeps original files and extracts readable HTML and EPUB text in reading order. Indexing searches the last 10% of each chunk for a natural break, fits inputs to the model’s token limit, and resumes from saved progress.
- Graph RAG for Worlds, with resumable extraction, relationship write-ups, and retrieval alongside book passages. Passage embedding and graph extraction run side by side. Graph extraction and summarization set aside items that fail three times and retry them on Resume. Indexing errors report Gemini timeouts and why Gemini blocked or cut off responses when it provides a reason. Tale presets group retrieval settings into General, Chunk RAG, and Graph RAG.
- Optional backup extraction model per World. When Google blocks a graph extraction or summary request, it moves to the backup model, and a blocked chunk stays on the backup for its remaining passes. Like the extraction model, the backup can be changed only while indexing is not running, and it stays editable after a failure so the World can resume. World Inspector saves which model and key produced each pass and summary, rebuilds each pass's input, keeps the backup model's raw output, and lists failed attempts with Google's raw block reason. Filter chunks to Backup only or Blocked, mark Backup, Mixed, and Blocked chunks, and search the graph with `/backup`.
- Book-grounded chat with Gemini 4 Hydrogen, Gemini 3.5 Flash-Lite, and Gemma 4 31B IT, with streamed Markdown replies and expandable thoughts as they arrive. Reply times update live, and reply and thought durations use compact minutes and seconds. Stop a reply or leave its Tale to save partial text. Input limit failures keep the conversation history.
- Edit, branch, and delete individual Tale messages. Saving a change to a signed AI reply clears its Gemini thinking signature. Regenerate the last AI reply or keep multiple alternatives with their own Thoughts and timing. A reply that still fails after key retries stays in its swipe slot. Send without keys to save a user message, then answer it later from the final turn.
- Message Context shows the saved model request for an AI reply, including prompt sections, selected passages and graph notes, chat history, and raw JSON. Retrieved passages are grouped by book with labels for chunk text and preceding overlap. The chunk budget includes those labels.
- World Inspector shows indexing stages, book chunks and extraction passes, and the working and published graphs. Activities shows live operations, recent request details, and the API key name used for each attempt.
- Tale Settings with named presets, reorderable prompt blocks, model and reasoning controls, retrieval settings, and editable XML wrappers. Prompt blocks show their character counts from the Tale’s last request. Custom presets can assign a role to every block, and Tale Settings remembers which sections are collapsed. The built-in Default preset keeps your saved chat keys, model, and reasoning settings and resets its other settings to the new defaults.
- Give Worlds a description and multiple First Messages. Choose an opening before the first send and keep it with the Tale.
- Create Personas with a name, portrait, and description. Set World and global defaults, and switch Personas within a Tale.
- Google AI Studio keys with creation, renaming, replacement, deletion, and World assignments. Choose multiple keys for embedding, graph extraction, retrieval, and chat. Shift-click selects or clears a range. Each selection advances on each request attempt.
- Quiet Windows launcher with prerequisite checks, startup and shutdown status, and database backup notices. Python prepares books and retrieves passages. Worlds and encrypted keys live in the TaleSide folder.
- Search Worlds by name, book name, or filename. Search Tale titles and messages with highlighted previews, and find any World’s Tales from Home.
- Dismissible app notifications, persistent chat error toasts, and saved provider errors for Worlds. Hover over a temporary notification to keep it until dismissed.
- Chat and embedding rotate through the selected keys until a request succeeds or each key has failed once. If a chat retry streams fresh output, it replaces the failed attempt’s partial reply.
- Forest-green app branding, a browser icon that adapts to light and dark themes, and wing-centered default World pictures.
