import { mailFrom, resendApiKey } from "./config";

// Outgoing email for follow-ups. One provider, Resend, behind two settings; without them an approved email is
// written to the server log, so the whole flow can be tried on a laptop and nothing can reach a real inbox
// by accident. The seed customers all have example.com addresses for the same reason.

export const mailConfigured = Boolean(resendApiKey && mailFrom);

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export type MailRoute = "resend" | "log";

export async function sendMail(mail: Mail): Promise<MailRoute> {
  if (!mailConfigured) {
    console.log(`[mail, not sent: no provider configured]\nTo: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`);
    return "log";
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${resendApiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from: mailFrom, to: [mail.to], subject: mail.subject, text: mail.text }),
  });
  if (!response.ok) throw new Error(`The mail provider answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return "resend";
}
