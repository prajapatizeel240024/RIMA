import nodemailer from "nodemailer";
import { gmailAppPassword, gmailUser, mailFrom, mailRedirectTo, resendApiKey } from "./config";

// Outgoing email for follow-ups. Two providers behind a few settings: Gmail over SMTP with an App Password,
// which any Google account can make in a minute, or Resend with an API key. Without either an approved email
// is written to the server log, so the whole flow can be tried on a laptop and nothing can reach a real inbox
// by accident. The seed customers all have example.com addresses for the same reason, so in a test set-up
// MAIL_REDIRECT_TO sends every approved email to one real address of yours instead.

export type MailProvider = "gmail" | "resend";
export type MailRoute = MailProvider | "log";

export const mailProvider: MailProvider | null = gmailUser && gmailAppPassword ? "gmail" : resendApiKey && mailFrom ? "resend" : null;
export const mailConfigured = mailProvider !== null;

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

const gmail = mailProvider === "gmail" ? nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: gmailUser!, pass: gmailAppPassword! } }) : null;

export async function sendMail(mail: Mail): Promise<MailRoute> {
  if (mailProvider === null) {
    console.log(`[mail, not sent: no provider configured]\nTo: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`);
    return "log";
  }
  // In a test set-up every email goes to one address of ours, with a first line saying who it was for.
  const to = mailRedirectTo ?? mail.to;
  const text = mailRedirectTo ? `[Test send: this email was addressed to ${mail.to}]\n\n${mail.text}` : mail.text;
  const from = mailFrom ?? gmailUser!;

  if (gmail) {
    try {
      await gmail.sendMail({ from, to, subject: mail.subject, text });
    } catch (error) {
      throw new Error(`Gmail did not accept the email: ${error instanceof Error ? error.message : String(error)}`);
    }
    return "gmail";
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${resendApiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject: mail.subject, text }),
  });
  if (!response.ok) throw new Error(`The mail provider answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  return "resend";
}
