// Text that is a secret wherever it appears: checked in app code and in import configs.
export const SECRET_PATTERNS = [
  [/sk_live_[0-9a-zA-Z]{10,}/, 'Stripe live secret key'],
  [/sk-ant-[0-9a-zA-Z_-]{10,}/, 'Anthropic API key'],
  [/sk-(proj-)?[0-9a-zA-Z]{20,}/, 'OpenAI API key'],
  [/AKIA[0-9A-Z]{16}/, 'AWS access key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/xox[baprs]-[0-9a-zA-Z-]{10,}/, 'Slack token'],
  [/\b\d{8,10}:[0-9A-Za-z_-]{35}\b/, 'Telegram bot token'],
  [/whsec_[0-9a-zA-Z+/=]{20,}/, 'webhook signing secret'],
  [/\bre_[0-9a-zA-Z]{8}_[0-9a-zA-Z]{20,}/, 'Resend API key'],
  [/rk_live_[0-9a-zA-Z]{10,}/, 'Stripe live restricted key'],
  [/\blive_[A-Za-z0-9_-]{20,}/, 'live secret key (payment providers)'],
]
