/**
 * Deterministic, topology-preserving anonymizer for Fortinet configs, API JSON, and CLI outputs.
 * Native Node.js ESM port of `anonymizer.py` (zero external deps, ~1ms latency).
 */

import crypto from "node:crypto";

const PRESERVED_IPV4 = new Set([
  "0.0.0.0", "127.0.0.1", "255.255.255.255", "255.255.255.254", "255.255.255.252",
  "255.255.255.248", "255.255.255.240", "255.255.255.224", "255.255.255.192",
  "255.255.255.128", "255.255.255.0", "255.255.254.0", "255.255.252.0", "255.255.248.0",
  "255.255.240.0", "255.255.224.0", "255.255.192.0", "255.255.128.0", "255.255.0.0",
  "255.254.0.0", "255.252.0.0", "255.248.0.0", "255.240.0.0", "255.224.0.0",
  "255.192.0.0", "255.128.0.0", "255.0.0.0", "169.254.0.0",
]);

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
const FORTI_ENC_RE = /\bENC\s+[A-Za-z0-9+/=._-]{8,}/g;
const SENSITIVE_SET_RE =
  /^(\s*set\s+(?:password|passwd|psksecret|secret|auth-pwd|priv-pwd|private-key|api-key|access-token|token|community|key|radius-secret|ldap-password|ssh-public-key\d*|accprofile-override-password|pre-shared-key|passphrase|auth-key|enc-key|fortitoken-cloud-key)\s+)(.+)$/gim;
const FORTI_SERIAL_RE = /\b((?:FGT|FGV|FGR|FG|FMG|FAZ|FSW|FS|S\d{3}|FP|FAP|FEX|FX)[A-Z0-9-]{2,6}[A-Z0-9]{8,12})\b/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const MAC_RE = /\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;

const SENSITIVE_JSON_KEYS = new Set([
  "password", "passwd", "psksecret", "secret", "private-key", "private_key",
  "certificate", "ca", "api-key", "api_key", "access_token", "token",
  "auth-pwd", "priv-pwd", "community", "passphrase", "pre-shared-key",
]);

function parseIpv4Octets(ipStr) {
  const parts = ipStr.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function classifyIpv4([a, b]) {
  const isLoopback = a === 127;
  const isLinkLocal = a === 169 && b === 254;
  const isMulticast = a >= 224 && a <= 239;
  // Matches Python ipaddress.is_private (RFC1918 + CGNAT 100.64/10 + TEST-NET + reserved private blocks)
  const isPrivate =
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && b === 51) ||
    (a === 203 && b === 0);
  return { isLoopback, isLinkLocal, isMulticast, isPrivate };
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class Anonymizer {
  constructor({ salt = "fortinet-lab-anon-v1", redactWords = [] } = {}) {
    this.salt = salt;
    this.redactWords = Array.isArray(redactWords) ? redactWords : [];
    this._ipMap = new Map();
    this._serialMap = new Map();
    this._emailMap = new Map();
    this._macMap = new Map();
    this.stats = {
      pem_blocks: 0,
      enc_secrets: 0,
      sensitive_set_lines: 0,
      ipv4_rewritten: 0,
      serials_rewritten: 0,
      emails_rewritten: 0,
      macs_rewritten: 0,
      custom_words_redacted: 0,
      json_secret_fields: 0,
    };
  }

  _hashBytes(value) {
    return crypto.createHash("sha256").update(`${this.salt}:${value}`, "utf8").digest();
  }

  mapIpv4(ipStr) {
    if (PRESERVED_IPV4.has(ipStr)) return ipStr;
    if (this._ipMap.has(ipStr)) return this._ipMap.get(ipStr);
    const octets = parseIpv4Octets(ipStr);
    if (!octets) return ipStr;

    const { isLoopback, isLinkLocal, isMulticast, isPrivate } = classifyIpv4(octets);
    if (isLoopback || isLinkLocal || isMulticast) return ipStr;

    const h = this._hashBytes(ipStr);
    let mapped;
    if (isPrivate) {
      const prefix = octets.slice(0, 3).join(".");
      const hp = this._hashBytes(`net:${prefix}`);
      mapped = `10.${(hp[0] % 200) + 10}.${(hp[1] % 250) + 1}.${octets[3]}`;
    } else {
      const pools = ["192.0.2", "198.51.100", "203.0.113"];
      const pool = pools[h[0] % pools.length];
      const host = (h[1] % 250) + 2;
      mapped = `${pool}.${host}`;
    }

    this._ipMap.set(ipStr, mapped);
    this.stats.ipv4_rewritten += 1;
    return mapped;
  }

  mapSerial(serial) {
    if (serial.length < 12 || !/\d/.test(serial)) return serial;
    if (this._serialMap.has(serial)) return this._serialMap.get(serial);
    const prefix = serial.slice(0, 6);
    const idx = this._serialMap.size + 1;
    const mapped = `${prefix}${String(idx).padStart(10, "0")}`.slice(0, 16);
    this._serialMap.set(serial, mapped);
    this.stats.serials_rewritten += 1;
    return mapped;
  }

  mapEmail(email) {
    if (this._emailMap.has(email)) return this._emailMap.get(email);
    const idx = this._emailMap.size + 1;
    const mapped = `user${String(idx).padStart(3, "0")}@lab.invalid`;
    this._emailMap.set(email, mapped);
    this.stats.emails_rewritten += 1;
    return mapped;
  }

  mapMac(mac) {
    const norm = mac.toLowerCase().replace(/-/g, ":");
    if (norm === "00:00:00:00:00:00" || norm === "ff:ff:ff:ff:ff:ff") return mac;
    if (this._macMap.has(norm)) return this._macMap.get(norm);
    const h = this._hashBytes(norm);
    const hex = (b) => b.toString(16).padStart(2, "0");
    const mapped = `02:00:00:${hex(h[0])}:${hex(h[1])}:${hex(h[2])}`;
    this._macMap.set(norm, mapped);
    this.stats.macs_rewritten += 1;
    return mapped;
  }

  scrubText(input) {
    let text = String(input || "");
    if (!text) return text;

    text = text.replace(PEM_BLOCK_RE, () => {
      this.stats.pem_blocks += 1;
      return "-----BEGIN REDACTED-----\n<REDACTED_CERT_OR_KEY>\n-----END REDACTED-----";
    });
    text = text.replace(FORTI_ENC_RE, () => {
      this.stats.enc_secrets += 1;
      return "ENC <REDACTED_SECRET>";
    });
    text = text.replace(SENSITIVE_SET_RE, (_, lead) => {
      this.stats.sensitive_set_lines += 1;
      return `${lead}"<REDACTED_SECRET>"`;
    });
    text = text.replace(EMAIL_RE, (m) => this.mapEmail(m));
    text = text.replace(MAC_RE, (m) => this.mapMac(m));
    text = text.replace(FORTI_SERIAL_RE, (_, s) => this.mapSerial(s));
    text = text.replace(IPV4_RE, (m) => this.mapIpv4(m));

    this.redactWords.forEach((rawWord, i) => {
      const w = String(rawWord || "").trim();
      if (w.length < 2) return;
      const re = new RegExp(escapeRegExp(w), "gi");
      let count = 0;
      text = text.replace(re, () => {
        count += 1;
        return `REDACTED_ORG_${String(i + 1).padStart(2, "0")}`;
      });
      this.stats.custom_words_redacted += count;
    });

    return text;
  }

  scrubJson(obj) {
    if (Array.isArray(obj)) return obj.map((item) => this.scrubJson(item));
    if (obj && typeof obj === "object") {
      const cleaned = {};
      for (const [k, v] of Object.entries(obj)) {
        if (SENSITIVE_JSON_KEYS.has(k.toLowerCase()) && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)) {
          this.stats.json_secret_fields += 1;
          cleaned[k] = "<REDACTED_SECRET>";
        } else {
          cleaned[k] = this.scrubJson(v);
        }
      }
      return cleaned;
    }
    if (typeof obj === "string") return this.scrubText(obj);
    return obj;
  }

  verifyNoLeaks(text) {
    const findings = [];
    if (/BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/.test(text)) {
      findings.push("Found unredacted PRIVATE KEY header");
    }
    if (/\bENC\s+(?!<REDACTED_SECRET>)[A-Za-z0-9+/=]{12,}/.test(text)) {
      findings.push("Found unredacted Fortinet ENC block");
    }
    for (const rawWord of this.redactWords) {
      const w = String(rawWord || "").trim();
      if (w.length >= 2 && new RegExp(escapeRegExp(w), "i").test(text)) {
        findings.push(`Found unredacted custom word: ${w}`);
      }
    }
    return findings;
  }

  summaryReport() {
    return {
      stats: { ...this.stats },
      unique_ips_mapped: this._ipMap.size,
      unique_serials_mapped: this._serialMap.size,
      unique_emails_mapped: this._emailMap.size,
      unique_macs_mapped: this._macMap.size,
    };
  }
}

export function anonymizeText(text, redactWords = []) {
  const a = new Anonymizer({ redactWords });
  const scrubbed = a.scrubText(text);
  return { scrubbed, report: a.summaryReport(), leaks: a.verifyNoLeaks(scrubbed) };
}
