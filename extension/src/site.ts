// What counts as "one site". Shared by the hub (bridge/security.ts) and the
// background, which both enforce the one-site-per-session lock.
//
// This is the registrable domain, approximated without the full public-suffix
// list: two labels, three under common country second levels, and one extra
// label under shared hosting domains where each subdomain is a different owner.
const COUNTRY_SECOND_LEVEL = /\.(?:(?:co|com|org|net|gov|ac|edu)\.[a-z]{2}|(?:or|ne|go|gr|ed|lg)\.jp|(?:me|ltd|plc)\.uk|(?:or|go|ne)\.kr|id\.au|eu\.org|(?:uk|us)\.com|adv\.br)$/;
const REGIONAL_CLOUD_RE = /(?:(?:^|\.)(?:s3|execute-api|elb|cloudfront|lambda-url)(?:[.-][a-z0-9-]+)*\.amazonaws\.com|(?:^|\.)lambda-url\.[a-z0-9-]+\.on\.aws|\.on\.aws)$/;
const SHARED_HOSTS = [
  "s3.amazonaws.com", "storage.googleapis.com", "blob.core.windows.net",
  "github.io", "gitlab.io", "pages.dev", "workers.dev", "vercel.app", "netlify.app", "web.app",
  "firebaseapp.com", "herokuapp.com", "azurewebsites.net", "azurestaticapps.net", "cloudfront.net",
  "amazonaws.com", "on.aws", "appspot.com", "blogspot.com", "onrender.com", "render.com",
  "fly.dev", "railway.app", "r2.dev", "hf.space", "lovable.app", "deno.dev",
  "replit.app", "replit.dev", "repl.co", "koyeb.app", "streamlit.app", "glitch.me",
  "ngrok.io", "ngrok-free.app", "translate.goog", "googleusercontent.com",
  "sharepoint.com", "atlassian.net", "zendesk.com", "myshopify.com", "wordpress.com", "notion.site",
  "webflow.io", "surge.sh",
  "substack.com", "tumblr.com", "wixsite.com", "ondigitalocean.app", "supabase.co",
].sort((a, b) => b.length - a.length);

/** The site an address belongs to, or null when it is not a web page. */
export function siteOf(url: string | null | undefined): string | null {
  if (!url) return null;
  let host: string;
  let port: string;
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return null;
    host = u.hostname.toLowerCase().replace(/\.+$/, "");
    if (!host) return null;
    port = u.port;
  } catch { return null; }
  // Isolate loopback and IP addresses by explicit non-default port.
  if (host === "localhost" || host.endsWith(".localhost") || /^[\d.]+$/.test(host) || host.includes(":") || !host.includes(".")) {
    return port ? `${host}:${port}` : host;
  }
  if (REGIONAL_CLOUD_RE.test(host)) return host;
  const parts = host.split(".");
  const shared = SHARED_HOSTS.find((s) => host.endsWith(`.${s}`));
  if (shared) return parts.slice(-(shared.split(".").length + 1)).join(".");
  return parts.slice(COUNTRY_SECOND_LEVEL.test(host) ? -3 : -2).join(".");
}

export function sameSite(a: string | null | undefined, b: string | null | undefined): boolean {
  const sa = siteOf(a), sb = siteOf(b);
  return !!sa && sa === sb;
}
