// Stands in for nodemailer inside the isolated web-jam-back the /book-gig integration test runs.
// Nothing leaves the machine: every message is appended to the JSON-lines file FAKE_MAIL_LOG
// names, with its envelope and copy, so the test can count deliveries and compare them.
import { appendFileSync } from "node:fs";

let sequence = 0;

export function createTransport() {
  return {
    sendMail(message) {
      const log = process.env.FAKE_MAIL_LOG;
      if (!log) throw new Error("fake nodemailer: FAKE_MAIL_LOG is not set");
      sequence += 1;
      const messageId = `<fake-${sequence}@book-gig.invalid>`;
      appendFileSync(
        log,
        JSON.stringify({
          messageId,
          from: message.from,
          to: message.to,
          cc: message.cc,
          subject: message.subject,
          html: message.html,
          attachments: (message.attachments || []).map((a) => a.cid || a.filename),
        }) + "\n",
      );
      return Promise.resolve({ messageId, accepted: [message.to], rejected: [] });
    },
    verify() {
      return Promise.resolve(true);
    },
    close() {},
  };
}

export default { createTransport };
