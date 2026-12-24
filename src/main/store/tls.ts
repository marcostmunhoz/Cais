import { createPublicKey, X509Certificate } from 'node:crypto';
import { m } from '@shared/i18n';
import { isCloudSqlInstanceName, isGcpProjectId, normalizeTls, tlsProblem, type TlsProblem } from '@shared/engines';
import type { Credential, MysqlTls } from '@shared/model';
import { CaisError } from '../errors';

export const MAX_PEM_BYTES = 64 * 1024;
const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;
const PUBLIC_KEY = /^-----BEGIN (RSA )?PUBLIC KEY-----[A-Za-z0-9+/=\s]+-----END \1PUBLIC KEY-----$/;

const refused = (message: string): CaisError => new CaisError(message, 'invalid-tls');

/** One or more certificates that parse, and nothing else. */
export function isCertificateBundle(pem: string): boolean {
  const blocks = pem.match(CERTIFICATE_BLOCK);
  if (!blocks || pem.replace(CERTIFICATE_BLOCK, '').trim() !== '') return false;
  try {
    for (const block of blocks) new X509Certificate(block);
    return true;
  } catch {
    return false;
  }
}

/** One RSA public key of at least 2048 bits (createPublicKey would also take a private key, hence the text check). */
export function isServerPublicKey(pem: string): boolean {
  if (!PUBLIC_KEY.test(pem)) return false;
  try {
    const key = createPublicKey(pem);
    return key.asymmetricKeyType === 'rsa' && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
  } catch {
    return false;
  }
}

export function tlsProblemMessage(problem: TlsProblem): string {
  const t = m().mainCatalog.tls;
  if (problem === 'password-cloudsql') return t.cloudSqlNeedsIam;
  return problem === 'iam-off' ? t.iamOff : t.iamNeedsCa;
}

/** The setting in its stored form, checked against the credential: what is missing or malformed ends with a message. */
export function validatedTls(input: MysqlTls, credential: Credential): MysqlTls {
  const t = m().mainCatalog.tls;
  const tls = normalizeTls(input);
  const pem = tls.mode === 'verify' ? (tls.ca ?? '') : tls.mode === 'off' ? tls.serverPublicKey : '';
  if (pem.includes('PRIVATE KEY')) throw refused(t.privateKey);
  if (Buffer.byteLength(pem) > MAX_PEM_BYTES) throw refused(t.tooLong);
  const problem = tlsProblem(tls, credential.kind);
  if (problem) throw refused(tlsProblemMessage(problem));
  if (tls.mode === 'verify') {
    if (tls.ca !== undefined && !isCertificateBundle(tls.ca)) throw refused(t.caInvalid);
    // without the name, any certificate a public authority signed would pass
    if (!tls.checkName && tls.ca === undefined) throw refused(t.nameCheckNeedsCa);
  } else if (tls.mode === 'off') {
    if (!isServerPublicKey(tls.serverPublicKey)) throw refused(t.keyInvalid);
  } else if (!tls.project || !tls.instance) {
    throw refused(t.cloudSqlInvalid);
  } else if (!isGcpProjectId(tls.project)) {
    throw refused(m().mainCatalog.gcpProjectInvalid);
  } else if (!isCloudSqlInstanceName(tls.instance)) {
    throw refused(t.instanceInvalid);
  }
  return tls;
}
