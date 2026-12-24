import { isIPv6 } from 'node:net';
import { AGENT_LOCALE, messagesFor, type Locale } from '@shared/i18n';
import type { MysqlTls } from '@shared/model';

/** Where an environment connects to: a MySQL server, or a Google Cloud project. */
export type RedactTarget = { host: string; port: number; tls?: MysqlTls } | { gcpProject: string };

/** A run that may be an IPv6 address (with [brackets], a %zone, an IPv4 tail or :port): `isIPv6` decides. */
const IPV6_RUN = /(?<![\w:.])(\[)?((?:[0-9A-Fa-f]{0,4}:){2,8}(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9A-Fa-f]{0,5}))(?:%[\w.-]+)?(\])?(:\d{1,5})?(?![\w:])/g;
const EUI64 = /^(?:[0-9A-Fa-f]{2}:){7}[0-9A-Fa-f]{2}$/;
/** With a digit (so `a::dec` in a statement is not one) and not an 8-byte MAC. Times and MAC addresses have no `::` and fewer groups. */
const isAddress = (s: string): boolean => isIPv6(s) && /\d/.test(s) && !EUI64.test(s);
const redactIpv6 = (text: string, server: string): string =>
  text.replace(IPV6_RUN, (all: string, _open: string | undefined, run: string) =>
    isAddress(run) || isAddress(run.replace(/:\d{1,5}$/, '')) ? server : all);

/**
 * Error text that goes to an agent must not carry the server address or the database login:
 * "No response from 10.0.0.5:3306", "Access denied for user 'app'@'10.0.0.9'", ...
 * BigQuery: the project id and the e-mail of any account (the person's or a service account).
 * Cloud SQL automatic certificate: also the project, the instance, its `sql.goog` names and e-mails.
 * The placeholders are in AGENT_LOCALE (English) unless the text is for the person (`locale`).
 */
export function redactForAgent(text: string, target: RedactTarget, locale: Locale = AGENT_LOCALE): string {
  const { server, user, project, account, instance } = messagesFor(locale).agentsUi.redact;
  let out = text;
  const emails = (value: string): string => value.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, () => account);
  // whole words only: an instance called "db" must not take letters out of other words
  const word = (value: string, name: string, placeholder: string): string =>
    value.replace(new RegExp(`(?<![A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'g'), () => placeholder);
  if ('gcpProject' in target) {
    // e-mails first: a service account's domain carries the project id (`sa@my-project.iam.gserviceaccount.com`)
    out = emails(out);
    const id = target.gcpProject.trim();
    if (id) out = out.split(id).join(project);
    // the project's name inside a domain-scoped id too ("example.com:my-project")
    const bare = id.includes(':') ? id.slice(id.indexOf(':') + 1) : '';
    if (bare) out = out.split(bare).join(project);
    return out;
  }
  if (target.tls?.mode === 'cloudsql') {
    out = emails(out);
    out = out.replace(/\b[A-Za-z0-9._-]+\.sql(?:-psa|-psc)?\.goog\b\.?/g, () => server);
    out = word(out, target.tls.project, project);
    const bare = target.tls.project.slice(target.tls.project.indexOf(':') + 1);
    out = word(out, bare, project);
    out = word(out, target.tls.instance, instance);
  }
  const host = target.host.trim();
  if (host) {
    out = out.split(`${host}:${target.port}`).join(server);
    out = out.split(host).join(server);
  }
  out = out.replace(/'[^']*'@'[^']*'/g, () => `'${user}'@'${server}'`);
  out = redactIpv6(out, server);
  out = out.replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, () => server);
  return out;
}
