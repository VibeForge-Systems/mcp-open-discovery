import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';

interface SessionOwner {
  clientId: string;
  /** Undefined until a token with a subject has used the session. */
  subject: string | undefined;
}

function subjectOf(auth: AuthInfo): string | undefined {
  const subject = auth.extra?.sub;
  return typeof subject === 'string' && subject !== '' ? subject : undefined;
}

/**
 * Which caller each HTTP session belongs to, so that knowing a session's id is not enough to use it.
 *
 * The client is compared always and the subject once the session has one. A realm can start naming
 * the subject while sessions are open, so a session opened without one takes the first subject that
 * its own client presents. After that a token without a subject is refused too.
 *
 * With OAuth off nobody is identified, no owner is recorded, and every request is permitted.
 */
export class SessionOwners {
  private readonly owners = new Map<string, SessionOwner>();

  record(sessionId: string, auth: AuthInfo | undefined): void {
    if (auth) {
      this.owners.set(sessionId, { clientId: auth.clientId, subject: subjectOf(auth) });
    }
  }

  forget(sessionId: string): void {
    this.owners.delete(sessionId);
  }

  permits(sessionId: string, auth: AuthInfo | undefined): boolean {
    const owner = this.owners.get(sessionId);
    if (!owner || !auth) {
      return !owner && !auth;
    }
    if (owner.clientId !== auth.clientId) {
      return false;
    }
    const subject = subjectOf(auth);
    if (owner.subject === undefined) {
      owner.subject = subject;
      return true;
    }
    return owner.subject === subject;
  }
}
