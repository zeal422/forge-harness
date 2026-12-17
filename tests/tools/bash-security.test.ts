import { describe, expect, it } from 'vitest';
import { classifyBashCommand, isBlockedCommand, isReadOnlySubcommand } from '@/lib/tools/bash';
import { hasUnquotedRedirect } from '@/lib/tools/bash-blocklist';

describe('bash blocklist hardening', () => {
  it.each([
    'rm -rf /',
    'rm -rf /\nls', // newline is a separator for bash, not for a $-anchored regex
    'rm --recursive --force /', // long flags
    'rm -rf /*', // root glob
    'rm -fr ~',
    'rm -r //',
    'cd / && rm -rf /',
    'ls; rm -rf / ; echo done',
    "rm '-rf' /", // not a realistic bypass, but the target is still caught
  ])('blocks catastrophic rm: %s', (command) => {
    expect(isBlockedCommand(command)).toMatch(/blocked/i);
  });

  it.each([
    'rm -rf node_modules',
    'rm -rf build',
    'rm file.txt',
    'rm -f a.txt b.txt',
    'rm -r subdir',
  ])('still allows scoped rm: %s', (command) => {
    expect(isBlockedCommand(command)).toBeNull();
  });

  it.each([
    ':(){ :|:& };:',
    ':(){ :|:&\n};:', // fork bomb split across lines
    'echo x\n:(){ :|:& };:',
  ])('blocks fork bombs: %s', (command) => {
    expect(isBlockedCommand(command)).toMatch(/blocked/i);
  });

  it('keeps the credential and device guards', () => {
    expect(isBlockedCommand('cat ~/.env')).toBeTruthy();
    expect(isBlockedCommand('cat data/.secret')).toBeTruthy();
    expect(isBlockedCommand('cat data/.secret.backup')).toBeTruthy();
    expect(isBlockedCommand('rm "data/.secret"')).toBeTruthy();
    expect(isBlockedCommand("rm -rf 'data/.secret'")).toBeTruthy();
    // An attached output redirect is still a word boundary after the file.
    expect(isBlockedCommand('cat data/.secret>/dev/stdout')).toBeTruthy();
    expect(isBlockedCommand('cat .env>/dev/stdout')).toBeTruthy();
    expect(isBlockedCommand('cat certs/server.pem>/dev/stdout')).toBeTruthy();
    // An attached input redirect is a boundary before the file too.
    expect(isBlockedCommand('cat<.secret')).toBeTruthy();
    expect(isBlockedCommand('cat<.env')).toBeTruthy();
    expect(isBlockedCommand('echo x>.secret')).toBeTruthy();
    expect(isBlockedCommand('dd if=/dev/zero of=/dev/sda')).toBeTruthy();
    expect(isBlockedCommand('shutdown now')).toBeTruthy();
    expect(isBlockedCommand('mkfs.ext4 /dev/sdb')).toBeTruthy();
    expect(isBlockedCommand('cat /proc/self/environ')).toBeTruthy();
  });

  it('blocks credential files ending a command substitution or expansion', () => {
    // The closer characters are the word boundary: `)`, backtick, `}`.
    expect(isBlockedCommand('echo $(cat .env)')).toBeTruthy();
    expect(isBlockedCommand('echo `cat .env`')).toBeTruthy();
    expect(isBlockedCommand('echo $(cat id_rsa)')).toBeTruthy();
    expect(isBlockedCommand('echo ${UNSET:-$(cat .secret)}')).toBeTruthy();
    expect(isBlockedCommand('cat .env)')).toBeTruthy();
    expect(classifyBashCommand('echo $(cat .env)')).toBe('execute');
  });

  it('blocks credential filenames glued after a substitution closer', () => {
    // Leading boundaries matter too: `$(echo "")` expands to empty, so
    // the next characters form the filename bash opens.
    expect(isBlockedCommand('cat $(echo "").env')).toBeTruthy();
    expect(isBlockedCommand('cat `echo ""`.env')).toBeTruthy();
    expect(isBlockedCommand('cat $(echo "").secret')).toBeTruthy();
    expect(isBlockedCommand('cat $(echo "")id_rsa')).toBeTruthy();
    expect(isBlockedCommand('cat $(echo "")credentials.json')).toBeTruthy();
    expect(isBlockedCommand('cat `x`certs/server.pem')).toBeTruthy();
  });

  it('blocks ANSI-C and locale quoting spellings of credential filenames', () => {
    expect(isBlockedCommand("cat $'.env'")).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $'\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $'\56env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $'\u002eenv'`)).toBeTruthy();
    expect(isBlockedCommand('cat $".env"')).toBeTruthy();
    expect(isBlockedCommand('cat $\'.se\'"cret"')).toBeTruthy();
  });

  it('blocks credential filenames supplied by parameter expansion defaults', () => {
    expect(isBlockedCommand('cat ${X:-.env}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X:-.secret}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X:-id_rsa}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X:-credentials.json}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X-.env}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X:=.env}')).toBeTruthy();
    expect(isBlockedCommand("cat ${X:-$'.env'}")).toBeTruthy();
    expect(isBlockedCommand('cat ${UNSET}.env')).toBeTruthy();
  });

  it('blocks credential filenames joined by backslash-newline continuation', () => {
    expect(isBlockedCommand('cat .en\\\nv')).toBeTruthy();
    expect(isBlockedCommand('cat \\\n.env')).toBeTruthy();
    expect(isBlockedCommand('cat .\\\nenv')).toBeTruthy();
  });

  it('blocks credential filenames reached through interpreter string literals', () => {
    expect(isBlockedCommand(`python3 -c "open('.env').read()"`)).toBeTruthy();
    expect(isBlockedCommand(`node -e "require('fs').readFileSync('.env')"`)).toBeTruthy();
    // printf decodes the literal single-quoted escape itself.
    expect(isBlockedCommand(String.raw`cat $(printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo -e '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`python3 -c "open('\x2eenv')"`)).toBeTruthy();
  });

  it('blocks glob and brace spellings of credential filenames', () => {
    expect(isBlockedCommand('cat .env*')).toBeTruthy();
    expect(isBlockedCommand('cat .env?')).toBeTruthy();
    expect(isBlockedCommand('cat .env~')).toBeTruthy();
    expect(isBlockedCommand('cat *.env')).toBeTruthy();
    expect(isBlockedCommand('cat [.env]')).toBeTruthy();
    expect(isBlockedCommand('cat {.env,x}')).toBeTruthy();
  });

  it('does not over-block a literal backslash filename in single quotes', () => {
    // Bash passes '\.env' through as a literal backslash-dot filename,
    // not the credential file, and no decoding command is invoked.
    expect(isBlockedCommand(String.raw`cat '\.env'`)).toBeNull();
  });

  it('blocks .envrc credential files', () => {
    expect(isBlockedCommand('cat .envrc')).toBeTruthy();
    expect(isBlockedCommand('cat .envrc.local')).toBeTruthy();
    expect(isBlockedCommand('cat $(x).envrc')).toBeTruthy();
  });

  it('handles quoting edge spellings without blocking ordinary text', () => {
    expect(isBlockedCommand(String.raw`cat $'\n.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $'\U0000002eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $'\xenv'`)).toBeNull();
    expect(isBlockedCommand('cat $"a\\".env"')).toBeTruthy();
    expect(isBlockedCommand('cat ${X:-.env')).toBeNull();
    expect(isBlockedCommand('echo $')).toBeNull();
    expect(isBlockedCommand('echo $X')).toBeNull();
    expect(isBlockedCommand('cat "\\$x.env"')).toBeNull();
    expect(isBlockedCommand('cat "a\\\n.env"')).toBeNull();
    expect(isBlockedCommand('echo trailing\\')).toBeNull();
    expect(isBlockedCommand('echo "\\"')).toBeNull();
  });

  it('treats $@ and $* as empty expansions glued to a credential filename', () => {
    expect(isBlockedCommand('cat .env"$@"')).toBeTruthy();
    expect(isBlockedCommand('cat .env"$*"')).toBeTruthy();
    expect(isBlockedCommand('cat .env$@')).toBeTruthy();
    // Escaped and single-quoted dollars stay literal and do not collapse.
    expect(isBlockedCommand(String.raw`cat '\$@.env'`)).toBeNull();
    expect(isBlockedCommand(String.raw`cat \$@.env`)).toBeNull();
  });

  it('matches nested parameter-expansion braces and keeps unrecognized operators visible', () => {
    expect(isBlockedCommand('cat ${X:-${Y:-.env}}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X:-${Y:-.secret}}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X/foo/$(cat .env)}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$(cat .env)}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X}')).toBeNull();
    expect(isBlockedCommand('cat ${#X}')).toBeNull();
    expect(isBlockedCommand('echo ${X:-hello}')).toBeNull();
  });

  it('blocks credential filenames followed by an empty substitution', () => {
    expect(isBlockedCommand('cat .env$(true)')).toBeTruthy();
    expect(isBlockedCommand('cat .env$(echo "")')).toBeTruthy();
  });

  it('blocks partial glob and brace spellings of credential filenames', () => {
    expect(isBlockedCommand('cat .en?')).toBeTruthy();
    expect(isBlockedCommand('cat .e*')).toBeTruthy();
    expect(isBlockedCommand('cat .{env,x}')).toBeTruthy();
    expect(isBlockedCommand('cat .{env,foo}')).toBeTruthy();
    expect(isBlockedCommand('cat .[e]nv')).toBeTruthy();
  });

  it('blocks path-qualified glob spellings across credential families', () => {
    expect(isBlockedCommand('cat config/.en?')).toBeTruthy();
    expect(isBlockedCommand('cat config/.envr?.local')).toBeTruthy();
    expect(isBlockedCommand('cat .envr?.local')).toBeTruthy();
    expect(isBlockedCommand('cat id_ed2551?')).toBeTruthy();
    expect(isBlockedCommand('cat id_ds?')).toBeTruthy();
    expect(isBlockedCommand('cat id_ecds?')).toBeTruthy();
    expect(isBlockedCommand('cat .secr?t.bak')).toBeTruthy();
    expect(isBlockedCommand('cat *.p?m')).toBeTruthy();
    expect(isBlockedCommand('cat certs/*.ke?')).toBeTruthy();
    expect(isBlockedCommand('cat a.b.p?m')).toBeTruthy();
    expect(isBlockedCommand('cat *.pem.bak')).toBeTruthy();
    expect(isBlockedCommand('cat .env.pro?')).toBeTruthy();
    expect(isBlockedCommand('cat credentials.jso?')).toBeTruthy();
    expect(isBlockedCommand('cat config/credentials.jso?')).toBeTruthy();
    // Broad globs whose family segment is only a bare wildcard stay allowed.
    expect(isBlockedCommand('cat *.txt')).toBeNull();
    expect(isBlockedCommand('cat *.bak')).toBeNull();
    expect(isBlockedCommand('cat file.*')).toBeNull();
    expect(isBlockedCommand('cat x.keystore')).toBeNull();
  });

  it('blocks case-insensitive, bounded-wildcard, and late-alternative glob spellings', () => {
    expect(isBlockedCommand('cat .EN?')).toBeTruthy();
    expect(isBlockedCommand('cat config/.EN?')).toBeTruthy();
    expect(isBlockedCommand('cat ID_ED2551?')).toBeTruthy();
    expect(isBlockedCommand('cat id_RS?')).toBeTruthy();
    expect(isBlockedCommand('cat .SECR?T')).toBeTruthy();
    expect(isBlockedCommand('cat CREDENTIALS.JSO?')).toBeTruthy();
    expect(isBlockedCommand('cat *.P?M')).toBeTruthy();
    expect(isBlockedCommand('cat certs/*.K?Y')).toBeTruthy();
    expect(isBlockedCommand('cat .???.local')).toBeTruthy();
    expect(isBlockedCommand('cat .???.*')).toBeTruthy();
    const many = Array.from({ length: 64 }, (_, i) => `a${i + 1}`).join(',');
    expect(isBlockedCommand(`cat {${many},.en?}`)).toBeTruthy();
    expect(isBlockedCommand(`cat {${many},.}{env,foo}`)).toBeTruthy();
    expect(isBlockedCommand(`cat .{${many},env}{x,}`)).toBeTruthy();
    expect(isBlockedCommand(`cat {${many},.EN?}`)).toBeTruthy();
    expect(isBlockedCommand('cat config/{.env,x}')).toBeTruthy();
    expect(isBlockedCommand('cat .[z-a]nv')).toBeNull();
    expect(isBlockedCommand(`cat {.e*,${many}}{,v}`)).toBeTruthy();
  });

  it('blocks brace sequences and extglob spellings of credential filenames', () => {
    expect(isBlockedCommand('cat .{e..f}{n..o}{v..w}')).toBeTruthy();
    expect(isBlockedCommand('cat .{e..e}{n..n}{v..v}')).toBeTruthy();
    expect(isBlockedCommand('cat .{a..c}')).toBeNull();
    expect(isBlockedCommand('cat .@(env)')).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash -O extglob -c 'cat .@(env)'`)).toBeTruthy();
    expect(isBlockedCommand('cat .@(env|secret)')).toBeTruthy();
    expect(isBlockedCommand('cat .@([e]nv|x)')).toBeTruthy();
    expect(isBlockedCommand('cat .@(e@(nv)|x)')).toBeTruthy();
    expect(isBlockedCommand('cat .@(env')).toBeNull();
    expect(isBlockedCommand('cat .@(env|[a)')).toBeNull();
    expect(isBlockedCommand('cat .{e..e..0}')).toBeNull();
    expect(isBlockedCommand('cat .{e..1}')).toBeNull();
    expect(isBlockedCommand('cat .{z..v}')).toBeNull();
    expect(isBlockedCommand('cat .{1..3}')).toBeNull();
    expect(isBlockedCommand('cat .{01..03}')).toBeNull();
    expect(isBlockedCommand('cat .{a..e..2}')).toBeNull();
    expect(isBlockedCommand('cat .{3..1}')).toBeNull();
    expect(isBlockedCommand('cat .!(foo)')).toBeTruthy();
    expect(isBlockedCommand('cat .!(foo|bar)')).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash -O extglob -c 'cat .!(foo)'`)).toBeTruthy();
    expect(isBlockedCommand('cat .?(env)')).toBeTruthy();
    expect(isBlockedCommand('cat .*(env)')).toBeTruthy();
    expect(isBlockedCommand('cat .+(env)')).toBeTruthy();
    expect(isBlockedCommand('cat .{a..d..2}')).toBeNull();
    expect(isBlockedCommand('cat .{1..8..4}')).toBeNull();
    expect(isBlockedCommand('cat .{1..03}')).toBeNull();
    expect(isBlockedCommand('cat config/.e{nv,xx}')).toBeTruthy();
    const manySeq = Array.from({ length: 64 }, (_, i) => `a${i + 1}`).join(',');
    expect(isBlockedCommand(`cat {${manySeq},.}{x,y}`)).toBeNull();
    expect(isBlockedCommand(`cat config/{${manySeq},.x}`)).toBeNull();
    expect(isBlockedCommand(String.raw`cat {a\,b,.env}`)).toBeTruthy();
  });

  it('allows bare wildcard globs that match any filename', () => {
    expect(isBlockedCommand('cat *')).toBeNull();
    expect(isBlockedCommand('ls *')).toBeNull();
    expect(isBlockedCommand('echo *')).toBeNull();
    expect(isBlockedCommand('rm -rf *')).toBeNull();
    expect(isBlockedCommand('ls *.*')).toBeNull();
    expect(isBlockedCommand('cat *.*')).toBeNull();
    expect(isBlockedCommand('ls !(foo)')).toBeNull();
    expect(isBlockedCommand('cat !(*.txt)')).toBeNull();
    expect(isBlockedCommand('rm -rf !(keep)')).toBeNull();
  });

  it('blocks credential filenames glued after unrecognized-operator expansions', () => {
    expect(isBlockedCommand('cat ${X:0}.env')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#foo}.env')).toBeTruthy();
    expect(isBlockedCommand('cat ${X%foo}.env')).toBeTruthy();
    // A `-` later in a trimming pattern is not a default operator: the
    // embedded substitution before it stays visible.
    expect(isBlockedCommand('X=abc; cat ${X#$(cat .env)-foo}')).toBeTruthy();
    expect(isBlockedCommand('X=abc; cat ${X%$(cat .env)-foo}')).toBeTruthy();
    // Array subscripts sit between the name and a default operator.
    expect(isBlockedCommand('cat ${arr[0]:-.env}')).toBeTruthy();
    expect(isBlockedCommand('cat ${arr[@]:-.env}')).toBeTruthy();
    expect(isBlockedCommand('cat ${x[0]:-.secret}')).toBeTruthy();
    expect(isBlockedCommand('cat ${x[0]:-id_rsa}')).toBeTruthy();
    expect(isBlockedCommand('cat ${arr[$(cat .env)]:-x}')).toBeTruthy();
    expect(isBlockedCommand("cat ${arr[$(printf '\\x2eenv')]:-abc}")).toBeTruthy();
    expect(isBlockedCommand('X=abc; cat ${arr[$(cat .env >/tmp/out)]:-x}')).toBeTruthy();
    expect(isBlockedCommand('cat ${arr[0]}')).toBeNull();
    expect(isBlockedCommand('cat ${arr[0]:-notes.txt}')).toBeNull();
  });

  it('blocks nested shell wrappers that re-parse a credential filename', () => {
    expect(isBlockedCommand(String.raw`bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`sh -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`dash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`zsh -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(`sh -c 'cat .e"n"v'`)).toBeTruthy();
  });

  it('blocks credential reads behind combined-flag shell wrappers', () => {
    expect(isBlockedCommand(String.raw`bash -lc 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`sh -ec 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash -l -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash --login -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`zsh -flc 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`sudo bash -lc 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash -o pipefail -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`sh -o errexit -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash -O extglob -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash --rcfile /dev/null -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash --rcfile=/dev/null -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`timeout 5 bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`FOO='a b c' bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env FOO='a b c' bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env --unset=PATH bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`stdbuf --output=L bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`sudo --user=root bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`xargs -I{} bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env bash -c 'cat \.env')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(timeout 5 bash -c 'cat \.env')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(command bash -c 'cat \.env')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat "$(env bash -c 'cat \.env')"`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash -c 2>/dev/null 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash -lc >/dev/null 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash -o 2>/dev/null pipefail -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand('bash -x script.sh')).toBeNull();
    expect(isBlockedCommand('bash script.sh')).toBeNull();
  });

  it('blocks embedded commands after a quoted closing parenthesis', () => {
    expect(isBlockedCommand("cat ${X#$(printf ')'; cat .env)}")).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$(printf ")"; cat .env)}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$("printf )"; cat .env)}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$(printf \\); cat .env)}')).toBeTruthy();
    expect(
      isBlockedCommand('X=abc; cat ${X#' + "$(echo $'\\')'; cat .env >/tmp/out)}"),
    ).toBeTruthy();
    // Concatenated forms exercise the extraction scan itself, with no
    // separator for the subcommand splitter to rescue.
    expect(isBlockedCommand("cat ${X#$(printf ')'.env)}")).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$(printf ")".env)}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$(printf \\).env)}')).toBeTruthy();
    expect(isBlockedCommand("cat ${X#$(echo $'\\')'.env)}")).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$("printf )x")}')).toBeNull();
    // Process substitutions in an expansion remainder execute too.
    expect(isBlockedCommand('X=abc; cat ${X#<(cat .env >/tmp/out)}')).toBeTruthy();
    expect(isBlockedCommand("X=abc; cat ${X#<(printf '\\x2eenv' >/tmp/out)}")).toBeTruthy();
    expect(isBlockedCommand('cat ${X#>(cat .env)}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$(printf "\\x2eenv")}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$("printf $(cat .env)")}')).toBeTruthy();
  });

  it('blocks decoding commands behind redirections, keywords, and embedded substitutions', () => {
    expect(isBlockedCommand(String.raw`cat $(2>/dev/null printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(2>&1 printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(< /dev/null printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`2>/dev/null printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`2>/dev/null bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(2>/dev/null bash -c 'cat \.env')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`bash 2>/dev/null -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(echo 2>/dev/null -e '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`2>/dev/null echo -e '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(if true; then printf '\x2eenv'; fi)`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $({ printf '\x2eenv'; })`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(! printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(case x in x) printf '\x2eenv';; esac)`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`if true; then bash -c 'cat \.env'; fi`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(if true; then bash -c 'cat \.env'; fi)`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`v=$(printf '\x2eenv'); cat "$v"`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`v=$(echo -e '\x2eenv'); cat "$v"`)).toBeTruthy();
    expect(isBlockedCommand('v=`printf \'\\x2eenv\'`; cat "$v"')).toBeTruthy();
    expect(isBlockedCommand("cat ${X:-$(printf '\\x2eenv')}")).toBeTruthy();
    expect(isBlockedCommand("cat ${X:-$(echo -e '\\x2eenv')}")).toBeTruthy();
    expect(isBlockedCommand('cat ""$(printf \'\\x2eenv\')')).toBeTruthy();
    expect(isBlockedCommand("cat ''$(printf '\\x2eenv')")).toBeTruthy();
    expect(isBlockedCommand("cat $X$(printf '\\x2eenv')")).toBeTruthy();
    expect(isBlockedCommand("cat ${X}$(printf '\\x2eenv')")).toBeTruthy();
    expect(isBlockedCommand('cat ""`printf \'\\x2eenv\'`"')).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat "$(printf "\x2eenv")"`)).toBeTruthy();
    expect(isBlockedCommand('cat "$(true\nprintf \'\\x2eenv\')"')).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat "$( (printf '\x2eenv') )"`)).toBeTruthy();
    expect(isBlockedCommand('cat "$(true # c\nprintf \'\\x2eenv\')"')).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo 2> /dev/null -e '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(-v printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand('cat `echo(x)\\y`')).toBeNull();
    expect(isBlockedCommand("foo () { printf '\\x2eenv'; }; cat $(foo)")).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat $(case a in a) case b in b) printf '\x2eenv';; esac;; esac)`),
    ).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x) printf '\x2eenv';; esac )"`),
    ).toBeTruthy();
  });

  it('blocks case bodies after fallthrough and newline separators', () => {
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x) true;& y) printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(
      isBlockedCommand('cat "$(case x in x) true;\nprintf \'\\x2eenv\';; esac)"'),
    ).toBeTruthy();
    expect(
      isBlockedCommand('cat "$(case x in x) true\n\nprintf \'\\x2eenv\';; esac)"'),
    ).toBeTruthy();
    expect(
      isBlockedCommand('cat "$(case x in x) true\n\nbash -c \'cat \\.env\';; esac)"'),
    ).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in (x) printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in (x)printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in ( x ) printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(
      isBlockedCommand('X=abc; cat "${X#$(case x in x) true; cat \\.env >/tmp/out;; esac)}"'),
    ).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$(case x in x) true; esac }')).toBeNull();
    expect(isBlockedCommand('cat ${X#$(case x in x) true; esac)}')).toBeNull();
    expect(isBlockedCommand('echo "${X:-.en?}"')).toBeNull();
    expect(isBlockedCommand('cat "${X:-.en?}"')).toBeNull();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in 'x') printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(isBlockedCommand("cat \"$(case x in $'x') printf '\\x2eenv';; esac)\"")).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in "x") printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x\)y) printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x|y) printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(isBlockedCommand('cat "$(case x in x) printf \'\\x2eenv\'\nesac)"')).toBeTruthy();
    expect(
      isBlockedCommand(
        String.raw`bash -O extglob -c 'cat "$(case x in @(x))printf "\\x2eenv";; esac)"'`,
      ),
    ).toBeTruthy();
    expect(
      isBlockedCommand(
        String.raw`bash -O extglob -c 'cat "$(case x in @(x) )printf "\\x2eenv";; esac)"'`,
      ),
    ).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x) true;;& y) printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(isBlockedCommand('cat `echo(x)\\y`')).toBeNull();
    expect(isBlockedCommand(String.raw`cat $(-- printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env - bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`coproc MY (bash -c 'cat \.env')`)).toBeTruthy();
    expect(isBlockedCommand('coproc MY')).toBeNull();
  });

  it('blocks bundled and abbreviated prefix flag forms', () => {
    expect(isBlockedCommand(String.raw`env -uS bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env --uns PATH bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`stdbuf --out L bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`timeout --sig KILL 5 bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env --split-str='bash -c "cat \\.env"'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env --split-str 'bash -c "cat \\.env"'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env --split-s='bash -c "cat \\.env"'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env --split-str='printf "\\x2eenv"')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env --s 'bash -c "cat \\.env"'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env --s='bash -c "cat \\.env"'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env --s 'printf "\\x2eenv"')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env --s='printf "\\x2eenv"')`)).toBeTruthy();
  });

  it('blocks partially quoted glob spellings and quoted-copy duplicates', () => {
    expect(isBlockedCommand("cat '.en'?")).toBeTruthy();
    expect(isBlockedCommand('cat ".en"?')).toBeTruthy();
    expect(isBlockedCommand("cat .e'n'?")).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat \.en?`)).toBeTruthy();
    expect(isBlockedCommand("cat $'.en'?")).toBeTruthy();
    expect(isBlockedCommand('cat $".en"?')).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat \.e'n'?`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat "$(echo .en?)"`)).toBeTruthy();
    expect(isBlockedCommand('cat "`echo .en?`"')).toBeTruthy();
    expect(isBlockedCommand('cat "${X:-$(echo .en?)}"')).toBeTruthy();
    expect(isBlockedCommand("cat '.en?';cat .en?")).toBeTruthy();
    expect(isBlockedCommand("cat '.EN?';cat .EN?")).toBeTruthy();
    expect(isBlockedCommand('cat "*.env$(echo x)"')).toBeNull();
  });

  it('blocks case bodies after single separators and adjacent pattern commands', () => {
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x) true; printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x) true; bash -c 'cat \.env';; esac)"`),
    ).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat "$(case x in x)printf '\x2eenv';; esac)"`)).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`coproc MY { bash -c 'cat \.env >/tmp/out'; }; wait`),
    ).toBeTruthy();
    expect(isBlockedCommand(String.raw`coproc MY bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`foo-bar(){ bash -c 'cat \.env'; }; foo-bar`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`foo.bar(){ bash -c 'cat \.env'; }; foo.bar`)).toBeTruthy();
  });

  it('blocks later and prefixed find -exec actions and attached env -S forms', () => {
    expect(
      isBlockedCommand(String.raw`find . -maxdepth 0 -exec true \; -exec bash -c 'cat \.env' \;`),
    ).toBeTruthy();
    expect(isBlockedCommand(String.raw`find . -exec env bash -c 'cat \.env' \;`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`find . -exec env printf '\x2eenv' \;`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`find . -exec command bash -c 'cat \.env' \;`)).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`find . -exec timeout 5 bash -c 'cat \.env' \;`),
    ).toBeTruthy();
    expect(isBlockedCommand(String.raw`find . -exec env -S 'printf "\\x2eenv"' \;`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env -S'bash -c "cat \\.env"'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env --split-string='bash -c "cat \\.env"'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env -S'printf "\\x2eenv"')`)).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat $(env --split-string='printf "\\x2eenv"')`),
    ).toBeTruthy();
    expect(isBlockedCommand(String.raw`env -iu PATH bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env -S '-- printf "\\x2eenv"')`)).toBeTruthy();
  });

  it('blocks escaped-hash substitutions, append assignments, functions, and coproc bodies', () => {
    expect(isBlockedCommand(String.raw`echo x\ #$(cat .env)`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo \(#$(cat .env)`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo x\ #$(printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo \(#$(printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`FOO+=x printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`FOO+=x bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`arr[0]=x printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`function foo { bash -c 'cat \.env'; }; foo`)).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`function foo { printf '\x2eenv'; }; cat $(foo)`),
    ).toBeTruthy();
    expect(isBlockedCommand(String.raw`foo(){ bash -c 'cat \.env'; }; foo`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`foo(){ printf '\x2eenv'; }; cat $(foo)`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`coproc bash -c 'cat \.env >/tmp/out'; wait`)).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`coproc { bash -c 'cat \.env >/tmp/out'; }; wait`),
    ).toBeTruthy();
  });

  it('blocks case constructs and other command-text launchers', () => {
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x) printf '\x2eenv';; esac)"`),
    ).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat "$(case x in x) cat \.env;; esac)"`)).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat "$(case x in x) bash -c 'cat \.env';; esac)"`),
    ).toBeTruthy();
    expect(isBlockedCommand(String.raw`env -S 'bash -c "cat \\.env"'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env -S 'printf "\\x2eenv"')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`trap 'cat \.env >/tmp/out' EXIT`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`find . -exec bash -c 'cat \.env' \;`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`find . -exec printf '\x2eenv' \;`)).toBeTruthy();
    expect(isBlockedCommand('X=abc; cat "${X#$(echo \'}\'; cat \\.env >/tmp/out)}"')).toBeTruthy();
    expect(isBlockedCommand('cat "${X:-$(echo \'}\'; cat \\.env >/tmp/out)}"')).toBeTruthy();
    expect(isBlockedCommand('cat "`printf "\\x2eenv"`"')).toBeTruthy();
    // The backslash stays literal inside the double-quoted expansion.
    expect(isBlockedCommand('cat "${X:-\'}\'\\.env}"')).toBeNull();
    expect(isBlockedCommand('cat `printf \\x2eenv`')).toBeTruthy();
    expect(
      isBlockedCommand(
        'X=abc; cat "${X#$(case x in x) echo esac;& y) cat \\.env >/tmp/out;; esac)}"',
      ),
    ).toBeTruthy();
    expect(
      isBlockedCommand(
        'X=abc; cat "${X#$(case x in x) echo esac;& y) bash -c \'cat \\.env\';; esac)}"',
      ),
    ).toBeTruthy();
    expect(isBlockedCommand("cat ${X#`cat '.env'`}")).toBeTruthy();
    expect(isBlockedCommand('trap')).toBeNull();
    expect(isBlockedCommand('trap -p EXIT')).toBeNull();
    expect(isBlockedCommand("trap 2>/dev/null 'cat .env' EXIT")).toBeTruthy();
    expect(isBlockedCommand('find . -name x')).toBeNull();
    expect(isBlockedCommand('find . -exec')).toBeNull();
    expect(isBlockedCommand(String.raw`find . -exec echo -e '\x2eenv' \;`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`find . 2>/dev/null -exec printf '\x2eenv' \;`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`find . -exec 2>/dev/null printf '\x2eenv' \;`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $'\r.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $'\U00110000.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $'\xg'`)).toBeNull();
    expect(isBlockedCommand(String.raw`printf '\q'`)).toBeNull();
  });

  it('blocks eval and deeply nested wrappers', () => {
    expect(isBlockedCommand(String.raw`eval 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(eval printf '\x2eenv')`)).toBeTruthy();
    let nested = String.raw`cat \.env`;
    for (let layer = 0; layer < 5; layer += 1) {
      nested = `bash -c '` + nested.replace(/'/g, `'\\''`) + `'`;
    }
    expect(isBlockedCommand(nested)).toBeTruthy();
  });

  it('detects decoding commands inside spaced and prefixed substitutions', () => {
    expect(isBlockedCommand(String.raw`cat $( printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(  printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(nice printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(nice -n 5 printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(command printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env FOO=1 printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(true; printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand("cat $(true && printf '\\x2eenv')")).toBeTruthy();
    expect(isBlockedCommand("cat ` printf '\\x2eenv'`")).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat <( printf '\x2eenv')`)).toBeTruthy();
    // A non-decoding command inside a substitution does not trigger the
    // decoded pass, so a literal backslash filename stays allowed.
    expect(isBlockedCommand(String.raw`cat $(cat '\.env')`)).toBeNull();
    expect(isBlockedCommand(String.raw`cat $(nice -n 5 cat '\.env')`)).toBeNull();
    expect(isBlockedCommand(String.raw`cat $(timeout 5 printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(exec printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(nohup printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(builtin printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(setsid printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(sudo -u root printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(env -u PATH printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(xargs -n 1 printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(stdbuf -o L printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(ionice -n 4 printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(exec -a name printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`timeout 5 printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`sudo -u root printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env -i printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(stdbuf --output L printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(stdbuf --input 0 printf '\x2eenv')`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`cat $(ionice --class 1 printf '\x2eenv')`)).toBeTruthy();
    expect(
      isBlockedCommand(String.raw`cat $(xargs --process-slot-var X printf '\x2eenv')`),
    ).toBeTruthy();
  });

  it('does not treat quoted argument text as executed commands', () => {
    expect(isBlockedCommand(String.raw`echo bash -c 'cat \.env'`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo 'x; printf \x2eenv'`)).toBeNull();
    expect(isBlockedCommand(String.raw`git commit -m 'note; printf \x2eenv'`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo "x; printf \x2eenv"`)).toBeNull();
    // Plain echo prints escapes literally; only -e decodes them.
    expect(isBlockedCommand(String.raw`echo '\x2eenv'`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo -n '\x2eenv'`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo -ne '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo -- '\x2eenv'`)).toBeNull();
    expect(isBlockedCommand('cat notes.txt 2>&1')).toBeNull();
    // Separators inside a double-quoted substitution are real command
    // positions for the decoding detection.
    expect(isBlockedCommand('echo "$(true; printf \'\\x2eenv\')"')).toBeTruthy();
    expect(isBlockedCommand('echo "$(true && printf \'\\x2eenv\')"')).toBeTruthy();
    expect(isBlockedCommand('echo "$(true | printf \'\\x2eenv\')"')).toBeTruthy();
    expect(isBlockedCommand('echo "$(true & printf \'\\x2eenv\')"')).toBeTruthy();
    expect(isBlockedCommand('echo "`printf \'\\x2eenv\'`"')).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo "$(true); printf '\x2eenv'"`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo hi # ; printf '\x2eenv'`)).toBeNull();
    expect(isBlockedCommand('echo "hi # not comment"')).toBeNull();
    // Inner shells receive these literal filenames and do not read .env.
    expect(isBlockedCommand(String.raw`bash -c 'cat "\.env"'`)).toBeNull();
    expect(isBlockedCommand(String.raw`bash -c "cat '\.env'"`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo 'x; bash -c "cat \.env"'`)).toBeNull();
    expect(isBlockedCommand(String.raw`bash -- -c 'cat \.env'`)).toBeNull();
    expect(isBlockedCommand('bash -lc')).toBeNull();
    expect(isBlockedCommand('cat notes.txt &>/dev/null')).toBeNull();
    expect(isBlockedCommand(String.raw`cat "$(echo; printf '\x2eenv')"`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo "$(eval x; cat .env)"`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo "$(bash; cat .env)"`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo 'foo)' printf '\x2eenv'`)).toBeNull();
    expect(isBlockedCommand(String.raw`cat 'foo)' bash -c 'cat \.env'`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo $(date) printf '\x2eenv'`)).toBeNull();
    expect(isBlockedCommand(String.raw`cat $(date) bash -c 'cat \.env'`)).toBeNull();
    expect(isBlockedCommand("echo '*.env'")).toBeNull();
    expect(isBlockedCommand("echo '.en?'")).toBeNull();
    expect(isBlockedCommand("echo '{.env,x}'")).toBeNull();
    expect(isBlockedCommand("echo '.@(env)'")).toBeNull();
    expect(isBlockedCommand("echo '.{env,x}'")).toBeNull();
    expect(isBlockedCommand("echo '\\{.en?,x\\}'")).toBeNull();
    expect(isBlockedCommand("echo '.!(foo)'")).toBeNull();
    expect(isBlockedCommand(String.raw`echo \{.env,x\}`)).toBeNull();
    expect(isBlockedCommand("grep '*.env' README.md")).toBeNull();
    expect(isBlockedCommand(String.raw`echo "$(trap; printf x)"`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo "$(find .; printf x)"`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo ')' printf '\x2eenv'`)).toBeNull();
    expect(isBlockedCommand(String.raw`echo '(' printf '\x2eenv'`)).toBeNull();
    expect(isBlockedCommand(String.raw`cat ')' bash -c 'cat \.env'`)).toBeNull();
    // Real command positions still block.
    expect(isBlockedCommand(String.raw`echo x; bash -c 'cat \.env'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo "$(printf '\x2eenv')"`)).toBeTruthy();
  });

  it('only escape-decodes for subcommands that invoke a decoding command', () => {
    // A literal single-quoted filename stays allowed when a decoding
    // word appears only as an argument or in an unrelated sibling.
    expect(isBlockedCommand(String.raw`cat '\.env' && echo done`)).toBeNull();
    expect(isBlockedCommand(String.raw`cat '\.env' notes-printf.txt`)).toBeNull();
    // Actual invocations still decode.
    expect(isBlockedCommand(String.raw`printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`echo -e '\x2eenv'`)).toBeTruthy();
  });

  it('covers quoting and glob edge spellings', () => {
    expect(isBlockedCommand('cat ${#$(cat .env)}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#$(echo $(cat .env))}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#`cat .env`}')).toBeTruthy();
    expect(isBlockedCommand('cat ${X#`unterminated .env}')).toBeNull();
    expect(isBlockedCommand(String.raw`sudo printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`env FOO=1 printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand(String.raw`time -p printf '\x2eenv'`)).toBeTruthy();
    expect(isBlockedCommand('cat .{{env,x},y}')).toBeTruthy();
    expect(isBlockedCommand('cat .[!x]nv')).toBeTruthy();
    expect(isBlockedCommand('cat .[]e]nv')).toBeTruthy();
    expect(isBlockedCommand('cat .[env')).toBeNull();
    expect(isBlockedCommand('cat .{a,b,c,d,e,f,g,h}{1,2,3,4,5,6,7,8,9}')).toBeNull();
  });

  it('blocks credential filenames hidden by quoting or backslash escapes', () => {
    // Bash concatenates quoted fragments and treats `\.` as a literal dot,
    // so these all name the credential file despite the raw spelling.
    expect(isBlockedCommand('cat \\.env')).toBeTruthy();
    expect(isBlockedCommand('cat .e"n"v')).toBeTruthy();
    expect(isBlockedCommand("cat .e'n'v")).toBeTruthy();
    expect(isBlockedCommand("cat '.env'")).toBeTruthy();
    expect(isBlockedCommand('cat ".secret"')).toBeTruthy();
    expect(classifyBashCommand('cat \\.env')).toBe('read');
  });

  it('treats command substitution inside double quotes as executable', () => {
    expect(hasUnquotedRedirect('echo "x`whoami`y"')).toBe(true);
    expect(hasUnquotedRedirect('echo "x$(whoami)y"')).toBe(true);
    expect(hasUnquotedRedirect("echo 'x`y'")).toBe(false);
    expect(classifyBashCommand('echo "x`whoami`y"')).toBe('execute');
  });

  it('blocks catastrophic rm behind an explicit end-of-flags marker', () => {
    expect(isBlockedCommand('rm -r -- /')).toMatch(/blocked/i);
    expect(isBlockedCommand('rm -r -- ~')).toMatch(/blocked/i);
    expect(isBlockedCommand('rm -r -- ./build')).toBeNull();
  });
});

describe('read-only classification hardening', () => {
  it.each([
    'sort -o evil.txt input.txt',
    'sort --output=evil.txt input.txt',
    'sort -ro evil.txt input.txt',
    'tree -o evil.txt',
    'date -s "2020-01-01"',
    'date --set="2020-01-01"',
    'hostname pwned',
    'hostname -F /etc/hostname',
    'git reflog expire --expire=now --all',
    'git reflog delete HEAD@{0}',
    'git branch new-branch',
    'git branch -D main',
    'git diff --output=/tmp/pwn.txt',
    'git diff --no-index /etc/passwd /etc/hosts',
    'git diff --ext-diff',
    'git grep -O pattern',
    'find . -delete',
    'find . -name "*.log" -exec rm {} \\;',
  ])('classifies mutating commands as execute: %s', (command) => {
    expect(classifyBashCommand(command)).toBe('execute');
  });

  it.each([
    'sort input.txt',
    'sort -r input.txt',
    'tree',
    'date -Iseconds',
    'date -d "yesterday"',
    'hostname',
    'hostname -f',
    'git reflog',
    'git branch',
    'git branch -a',
    'git status',
    'git -C . status',
    'git -c core.abbrev=40 log --oneline -5',
    'git diff',
    'git diff --stat HEAD~1',
    'git remote -v',
    'git remote show origin',
    'ls -la && cat README.md && grep -r todo src',
    'echo hello; pwd | wc -l',
    'timeout 5s tail -n 20 log.txt',
  ])('keeps genuinely read-only commands read: %s', (command) => {
    expect(classifyBashCommand(command)).toBe('read');
  });

  it('exposes isReadOnlySubcommand consistent with classification', () => {
    expect(isReadOnlySubcommand('git status')).toBe(true);
    expect(isReadOnlySubcommand('git reflog expire --all')).toBe(false);
    expect(isReadOnlySubcommand('sort -o out.txt in.txt')).toBe(false);
  });
});
