'use strict';

// A CHILD'S STDERR IS EVIDENCE THAT ARRIVES WHEN IT ARRIVES, NOT WHEN YOU ASK FOR IT.
//
// THE DEFECT THIS EXISTS FOR, MEASURED. A suite that spawns a child accumulates its stderr in an
// async 'data' handler and then reads that buffer SYNCHRONOUSLY at the moment some other thing
// settles — usually a JSON-RPC response. But the response crossed the child's STDOUT pipe and the
// evidence crossed its STDERR pipe, and there is no delivery ordering between two pipe fds. The
// two writes can leave the child microseconds apart, in one tick, and still be reported to the
// parent's event loop in either order. Whichever one libuv reports first has already decided the
// assertion, and no amount of awaiting in between can rescue it: `await` schedules a MICROTASK,
// and the microtask queue drains completely before the loop moves to the next handle's I/O
// callback. So every `.then()` between the response arriving and the buffer being read runs while
// the stderr chunk is still unread in the kernel.
//
// So the snapshot is a coin flip weighted by machine load, and the load does not have to be
// exotic. Measured against this repo's test_sandbox_child_ipc.js as it stood before this helper —
// 200 consecutive runs with eight nice'd CPU hogs spinning — 35 lost the write. All 35 failed on
// that one assertion and no other, and all 165 survivors printed it green. On an idle box the same
// suite loses it closer to 1 run in 150, which is precisely why it survived three rounds of
// investigation: a dozen green runs at that rate is the expected outcome, not an exoneration.
// It is not CI-specific and never was; with Actions disabled the push-stage bar is the only place
// a red stops anything at all — see NOT COVERED at the top of .vibeforge/gates.yaml.
//
// WHAT DOES NOT FIX IT: SEPARATING THE TWO WRITES. Modelled on this box with the same shape — a
// child writing an unterminated stderr marker and then a response line, the parent snapshotting on
// the response, 2000 rounds per variant interleaved round-robin so load drift cannot be mistaken
// for an effect — the snapshot lost the marker in 2.60% of rounds when both writes were in one
// child tick, 0.95% with the response deferred by `process.nextTick`, and STILL 0.45% with a whole
// `setImmediate` of separation. Deferral buys a factor, never a guarantee, because a sleep encodes
// a guess about scheduling and the scheduler is the thing that varies. The only sound observation
// is to WAIT for the bytes, against a deadline so a genuinely absent write is reported rather than
// hung on.
//
// WHAT THIS DELIBERATELY KEEPS. Waiting is not weakening. A regression that stops the child
// redirecting plugin stdout to stderr makes the needle never arrive at all, so `waitFor` still
// fails — it just spends the deadline saying so instead of failing instantly. And the two
// outcomes are reported as DIFFERENT findings, because they are:
//
//   - the stream ENDED and the needle was never in it — an absence, and proof;
//   - the deadline expired with the stream still open — a timeout, and only evidence that the
//     write had not arrived yet.
//
// Conflating those is how the next person misdiagnoses this. A test that says "the write never
// happened" when it means "I stopped waiting" sends them looking for a product defect that is not
// there.
//
// AND THE OTHER HALF OF THE PROBLEM, WHICH `waitFor` CANNOT REACH: A NEGATIVE ASSERTION.
//
// `waitFor` needs a needle. "NOT ONE ERR_ACCESS_DENIED anywhere in that child's stderr" has none —
// there is nothing to wait FOR, so the only sound moment to read the buffer is once nothing further
// can arrive. That is what `waitForEnd` is: the same three-way honesty, with the stream's own end as
// the delivery guarantee instead of a byte pattern.
//
// WHY A SLEEP IS NOT THAT, MEASURED against test_sandbox_runtime_packages.js's driveChild. It closed
// the transport and then slept 1500 ms. `StdioClientTransport.close()` (SDK client/stdio.js:150-185)
// awaits the child's 'close' event, and Node emits ChildProcess 'close' only after the stdio streams
// have closed — so on the HEALTHY path the stderr PassThrough had already ENDED 0-2 ms BEFORE close()
// resolved (3/3 runs on this box, close itself taking 8-12 ms). An ended stream cannot deliver
// anything further, so the sleep was not protecting the assertion; it was costing 3 s a run.
//
// The exposure it left open is the case a sleep cannot help with either. close() has a SIGKILL
// escape at stdio.js:175-182: a child that outlives 2 s + 2 s is SIGKILLed and close() returns
// WITHOUT awaiting 'close'. A negative assertion read there cannot tell "the child was never
// refused" from "the refusal is still in the pipe" — and it reports the first, in green.
//
// SO THE DEADLINE MUST FAIL THE CHECK, NEVER FALL THROUGH TO THE READ. A wait that expires and then
// reads the buffer anyway is strictly WORSE than the sleep it replaced: the sleep at least flakes,
// while a silent fallthrough DELETES a security assertion and keeps printing it green. Every caller
// making a NEGATIVE assertion is expected to assert on the outcome of `waitForEnd` before reading
// `text()`. A caller whose assertions are positive may read without it — an unfinished stream can
// then only fail it, never certify it — and at least one does.

/**
 * Accumulate a child stream and let a suite AWAIT what it is about to assert on.
 *
 * @param {NodeJS.ReadableStream | null | undefined} stream the child's stderr (or stdout)
 * @param {{ label?: string }} [options] how the stream is named in failure messages
 */
function collectStream(stream, options = {}) {
  const label = options.label || "the child's stderr";
  let text = '';
  let ended = false;
  /** @type {Set<() => void>} */
  const waiters = new Set();

  const notify = () => {
    for (const waiter of [...waiters]) {
      waiter();
    }
  };

  if (stream) {
    stream.on('data', (chunk) => {
      text += chunk.toString();
      notify();
    });
    // 'end' and 'close' both mean nothing further can arrive; whichever comes first ends the wait.
    // Without this, an absent needle would only ever be reported as a timeout, and the strongest
    // finding available — "the stream is finished and it is not in there" — would be thrown away.
    const finish = () => {
      ended = true;
      notify();
    };
    stream.on('end', finish);
    stream.on('close', finish);
  }

  const describe = (needle) => (needle instanceof RegExp ? String(needle) : JSON.stringify(needle));
  const matches = (needle) => (needle instanceof RegExp ? needle.test(text) : text.includes(needle));

  /** The last of what arrived, which is the part a failure needs quoted. */
  const tail = (limit = 400) => JSON.stringify(text.length > limit ? `…${text.slice(-limit)}` : text);

  return {
    /** Everything that has arrived SO FAR. Only sound for an assertion you have already awaited. */
    text: () => text,

    /** Whether the stream is finished, so "not yet" and "not ever" can be told apart. */
    isEnded: () => ended,

    /** Forget what has arrived, for a check that wants only what comes next. */
    reset: () => {
      text = '';
    },

    /**
     * Resolve once `needle` (string or RegExp) is in the accumulated text; reject at the deadline.
     *
     * @param {string | RegExp} needle
     * @param {{ timeoutMs?: number, what?: string }} [waitOptions]
     */
    waitFor(needle, waitOptions = {}) {
      const timeoutMs = waitOptions.timeoutMs === undefined ? 5000 : waitOptions.timeoutMs;
      const what = waitOptions.what || describe(needle);

      if (matches(needle)) {
        return Promise.resolve(text);
      }
      if (!stream) {
        return Promise.reject(
          new Error(`${label} was never piped, so ${what} can never arrive — this suite is measuring nothing.`),
        );
      }

      return new Promise((resolve, reject) => {
        let check = () => {};
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(
            new Error(
              `TIMEOUT after ${timeoutMs}ms: ${what} had not reached ${label} yet. ${label} is still open, so this ` +
                `is a deadline, NOT proof the write never happened — before hunting a product defect, check whether ` +
                `${timeoutMs}ms is simply too short on a loaded machine. Saw: ${tail()}`,
            ),
          );
        }, timeoutMs);

        check = () => {
          if (matches(needle)) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve(text);
            return;
          }
          if (ended) {
            clearTimeout(timer);
            waiters.delete(check);
            reject(
              new Error(
                `ABSENT: ${label} ENDED without ${what} ever arriving. Nothing further can come, so this is proof ` +
                  `the write did not happen — not a timing artefact. Saw: ${tail()}`,
              ),
            );
          }
        };
        waiters.add(check);
        // The stream may already have ended between construction and this call.
        check();
      });
    },

    /**
     * Resolve once NOTHING FURTHER CAN ARRIVE; reject at the deadline, and reject at once if there
     * is no stream to end.
     *
     * This is the delivery guarantee a NEGATIVE assertion needs. Read `text()` only after this has
     * RESOLVED, and assert on that fact — a rejection means the read would have been a guess.
     *
     * @param {{ timeoutMs?: number }} [waitOptions]
     */
    waitForEnd(waitOptions = {}) {
      const timeoutMs = waitOptions.timeoutMs === undefined ? 5000 : waitOptions.timeoutMs;

      if (ended) {
        return Promise.resolve(text);
      }
      if (!stream) {
        return Promise.reject(
          new Error(
            `${label} was never piped, so it can never end and nothing was ever collected from it — a ` +
              `negative assertion read from this buffer would be certifying an empty string, not an absence.`,
          ),
        );
      }

      return new Promise((resolve, reject) => {
        let check = () => {};
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(
            new Error(
              `TIMEOUT after ${timeoutMs}ms: ${label} had NOT ended, so more may still be in flight. A ` +
                `negative assertion read here would prove nothing — it would report "absent" when it means ` +
                `"not delivered yet". Check whether the child is refusing to die before hunting a product ` +
                `defect. Saw ${text.length} byte(s): ${tail()}`,
            ),
          );
        }, timeoutMs);

        check = () => {
          if (!ended) {
            return;
          }
          clearTimeout(timer);
          waiters.delete(check);
          resolve(text);
        };
        waiters.add(check);
        // The stream may have ended between construction and this call.
        check();
      });
    },
  };
}

module.exports = { collectStream };
