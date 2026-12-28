---
"@aoagents/ao-core": minor
---

Resolve `identities.<id>.tokenSecret` outside Google Cloud too: a service-account key file, named by `GOOGLE_APPLICATION_CREDENTIALS` or in gcloud's `application_default_credentials.json`, is used before the GCE metadata server.
