# Legislative reform workspace

The new `/laws#analysis` view generates **private draft proposals** using the existing local Qwen chat endpoint. It fetches the selected source article/paragraph from the original-document API, never rewrites the library, and attaches the Gazette URL, source page when known, hash when present, proposal rationale, and checks to complete before accepting a reform. Long provisions are not silently truncated; select a smaller paragraph. The reference is the original publication, not a guarantee of current legal status.

`/laws#proposals` lists local drafts on loopback and only explicitly published proposals on the hosted reader. Local records are stored in the user's browser localStorage, scoped to the origin (`127.0.0.1:3001` and `localhost:3001` are different). Export JSON for backup or human review. Review flags are local declarations, not legal certification; rejected drafts remain in the history and are not promoted on the homepage. No model output is published automatically.

For an intentional public release, first verify the source and current law, related provisions, rationale, proposed wording, rights and effects. Review the exported JSON and remove private focus/context if present. A maintainer can add the explicitly approved, sanitized record (with `published: true`) to `publishedReforms` in `public/laws/app.js`; never copy a local draft wholesale into public content. The hosted reader serves the same static UI through the read-only library relay. There is deliberately no public write endpoint and no new public access to the local AI.

Local UI: http://127.0.0.1:3001/laws/#analysis
Hosted UI: https://appofasi.gr/laws#proposals
