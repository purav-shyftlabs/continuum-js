// Imported first by the dataset scripts: disable session and memory for evaluation (avoids needing
// Redis/Qdrant) before any Continuum module reads its settings.
process.env.SESSION_ENABLED ??= "false";
process.env.MEMORY_ENABLED ??= "false";
