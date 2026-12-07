const nodemailer = require('nodemailer');

function getTransporter() {
  const host = process.env.SMTP_HOST || (process.env.GMAIL_USER ? 'smtp.gmail.com' : null);
  const port = Number(process.env.SMTP_PORT) || 587;
  const user = process.env.SMTP_USER || process.env.GMAIL_USER;
  const pass = process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD;

  if (host && user && pass) {
    return nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass }
    });
  }
  return null;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendPasswordResetEmail({ to, username, resetUrl }) {
  const transporter = getTransporter();
  if (!transporter) {
    return { sent: false, reason: 'SMTP not configured in environment variables (SMTP_HOST, SMTP_USER, SMTP_PASS)' };
  }

  const from = process.env.SMTP_FROM || `"NetWorth Tracker" <${process.env.SMTP_USER || process.env.GMAIL_USER}>`;
  const safeUser = escapeHtml(username);
  const safeUrl = escapeHtml(resetUrl);

  const info = await transporter.sendMail({
    from,
    to,
    subject: 'NetWorth Tracker — Reset Your Password',
    text: `Hello ${username},\n\nYou requested to reset your password for NetWorth Tracker.\n\nClick the link below to set a new password:\n${resetUrl}\n\nThis link will expire in 1 hour.\nIf you did not request this, please ignore this email.`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 28px; background: #0f172a; color: #f8fafc; border-radius: 12px; border: 1px solid rgba(255,255,255,0.1);">
        <h2 style="color: #38bdf8; margin-top: 0; font-size: 22px;">💎 NetWorth Tracker</h2>
        <p style="font-size: 15px; color: #cbd5e1;">Hello <strong>${safeUser}</strong>,</p>
        <p style="font-size: 14px; color: #cbd5e1; line-height: 1.5;">You requested to reset your password. Click the button below to choose a new password. This link is valid for <strong>1 hour</strong>.</p>
        <div style="margin: 28px 0; text-align: center;">
          <a href="${safeUrl}" style="background: #0ea5e9; color: #ffffff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-weight: 600; font-size: 15px; display: inline-block;">Reset Password</a>
        </div>
        <p style="font-size: 12px; color: #94a3b8; line-height: 1.4;">If the button above does not work, copy and paste this link into your browser:<br/><a href="${safeUrl}" style="color: #38bdf8; word-break: break-all;">${safeUrl}</a></p>
        <hr style="border: 0; border-top: 1px solid #1e293b; margin: 24px 0;" />
        <p style="font-size: 11px; color: #64748b; margin-bottom: 0;">If you did not request a password reset, you can safely ignore this email. Your account remains secure.</p>
      </div>
    `
  });

  return { sent: true, messageId: info.messageId };
}

module.exports = { sendPasswordResetEmail, getTransporter };
