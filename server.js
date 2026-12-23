// Vercel's entry point. Without this file it would pick src/app.ts, which doesn't start a server.
// Vercel only recognises an entry that imports express itself.
import "express";
import "./dist/index.js";
