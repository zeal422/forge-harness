import { describe, expect, it } from 'vitest';
import { isBlockedCommand } from '@/lib/tools/bash';

describe('bash blocklist hardening: keyword-led case constructs', () => {
  it.each([
    String.raw`cat "$(if true; then case x in x) printf '\x2eenv';; esac; fi)"`,
    String.raw`cat "$(if true; then case x in x) bash -c 'cat \.env';; esac; fi)"`,
    String.raw`cat "$(while false; do :; done; if true; then case x in x) printf '\x2eenv';; esac; fi)"`,
    String.raw`cat "$(if true; then { case x in x) printf '\x2eenv';; esac; }; fi)"`,
    String.raw`cat "$(if true; then echo ok; else case x in x) printf '\x2eenv';; esac; fi)"`,
    String.raw`cat "$(while false; do case x in x) printf '\x2eenv';; esac; done)"`,
    String.raw`cat "$(! case x in x) printf '\x2eenv';; esac)"`,
    String.raw`cat "$({ case x in x) printf '\x2eenv';; esac; })"`,
    String.raw`cat "$(foo() { case x in x) printf '\x2eenv';; esac; }; foo)"`,
    'X=abc; cat "${X#$(echo hi; case x in x) cat \\.env >/tmp/out;; esac)}"',
    'X=abc; cat "${X#$( case x in x) cat \\.env >/tmp/out;; esac)}"',
    'X=abc; cat "${X#$(if true; then case x in x) cat \\.env >/tmp/out;; esac; fi)}"',
    'X=abc; cat "${X#$(echo hi;  \t case x in x) cat \\.env >/tmp/out;; esac)}"',
    'X=abc; cat "${X#$(if true; then { case x in x) cat \\.env >/tmp/out;; esac; }; fi)}"',
    'X=abc; cat "${X#$(foo() { case x in x) cat \\.env >/tmp/out;; esac; }; foo)}"',
    String.raw`cat "$(function foo { case x in x) printf '\x2eenv';; esac; }; foo)"`,
    String.raw`cat "$(function foo { case x in x) bash -c 'cat \.env';; esac; }; foo)"`,
    String.raw`cat "$(coproc { case x in x) printf '\x2eenv';; esac; })"`,
    String.raw`cat "$(coproc MY { case x in x) printf '\x2eenv';; esac; }; wait)"`,
    String.raw`cat "$(function foo() { case x in x) printf '\x2eenv';; esac; }; foo)"`,
    'X=abc; cat "${X#$(function foo { case x in x) cat \\.env >/tmp/out;; esac; }; foo)}"',
    'X=abc; cat "${X#$(coproc MY { case x in x) cat \\.env >/tmp/out;; esac; }; wait)}"',
    'X=abc; cat "${X#$(coproc { case x in x) cat \\.env >/tmp/out;; esac; })}"',
    String.raw`cat "$(function foo-bar { case x in x) printf '\x2eenv';; esac; }; foo-bar)"`,
    String.raw`cat "$(function foo.bar { case x in x) printf '\x2eenv';; esac; }; foo.bar)"`,
    'X=abc; cat "${X#$(function foo-bar { case x in x) cat \\.env >/tmp/out;; esac; }; foo-bar)}"',
    'X=abc; cat "${X#$(function foo.bar { case x in x) cat \\.env >/tmp/out;; esac; }; foo.bar)}"',
    'X=abc; cat "${X#$(function foo.bar-baz_qux2 { case x in x) cat \\.env >/tmp/out;; esac; }; foo.bar-baz_qux2)}"',
  ])('blocks keyword-led case bodies: %s', (command) => {
    expect(isBlockedCommand(command)).toBeTruthy();
  });

  it.each([
    'echo then case',
    'echo coproc {',
    'echo function foo',
    'echo {case,esac}',
    String.raw`cat "$(echo {case,x})"`,
    'X=abc; cat "${X#$(echo coproc {case,x})}"',
  ])('allows keywords as ordinary arguments: %s', (command) => {
    expect(isBlockedCommand(command)).toBeNull();
  });
});
