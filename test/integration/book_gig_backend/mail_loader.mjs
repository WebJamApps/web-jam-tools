// Node `--import` hook for the isolated web-jam-back: resolves `nodemailer` to the recording
// fake beside this file, so the backend's real mailer code runs without a real transport.
import { register } from "node:module";

register(
  "data:text/javascript," + encodeURIComponent(`
    export async function resolve(specifier, context, next) {
      if (specifier === "nodemailer") {
        return { url: ${
    JSON.stringify(new URL("./fake_nodemailer.mjs", import.meta.url).href)
  }, shortCircuit: true };
      }
      return next(specifier, context);
    }
  `),
);
