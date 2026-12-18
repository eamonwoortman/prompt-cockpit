import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rootFolderGuard } from '../src/root-folder-guard.js';

const options = { platform: 'win32', statPath: async (p) => {
  if (/^[CD]:\\(Users|Dev)$/i.test(p)) return { isDirectory: () => true };
  throw Object.assign(new Error('missing'), { code: 'ENOENT' });
} };
const check = (command, cwd = 'D:\\Dev\\project') => rootFolderGuard(command, cwd, options);

test('blocks common literal root-folder creation commands', async () => {
  for (const command of ['mkdir C:/c/bla', 'md D:\\new\\nested', 'New-Item -ItemType Directory -Path "C:\\new folder\\child"', 'mkdir newfolder']) {
    const cwd = command === 'mkdir newfolder' ? 'D:\\' : undefined;
    assert.match(await check(command, cwd), /ask the user to create it/i, command);
  }
});

test('allows existing root folders and other commands', async () => {
  for (const command of ['mkdir D:\\Dev\\project\\temp', 'mkdir C:\\Users\\person\\temp', 'git status']) {
    assert.equal(await check(command), null, command);
  }
  assert.equal(await rootFolderGuard('mkdir C:\\new', 'D:\\', { ...options, platform: 'linux' }), null);
});

test('blocks PowerShell New-Item colon syntax, quoted Directory, and ni alias', async () => {
  const blocked = [
    'New-Item -ItemType:Directory -Path C:\\new',
    'New-Item -Type:Directory -Path "C:\\new folder\\child"',
    'new-item -itemtype:directory C:\\new',
    'New-Item -ItemType "Directory" -Path C:\\new',
    "New-Item -ItemType 'Directory' -Path 'C:\\new'",
    'New-Item -ItemType:"Directory" -Path:"C:\\new folder\\child"',
    "New-Item -Type:'Directory' -Path:'C:\\new folder'",
    'ni -ItemType Directory -Path C:\\new',
    'NI -ItemType:Directory "C:\\new folder"',
    'Ni -Type:"Directory" C:\\new',
  ];
  for (const command of blocked) {
    assert.match(await check(command), /ask the user to create it/i, command);
  }
});

test('handles -Path and -Name combinations accurately', async () => {
  assert.match(await check('New-Item -ItemType Directory -Name newfolder', 'D:\\'), /ask the user to create it/i);
  assert.match(await check('New-Item -ItemType:Directory -Name:newfolder', 'D:\\'), /ask the user to create it/i);
  assert.match(await check('ni -ItemType Directory -Name:"new folder"', 'D:\\'), /ask the user to create it/i);
  assert.match(await check('New-Item -ItemType Directory -Path "C:\\" -Name "newfolder"'), /ask the user to create it/i);
  assert.match(await check('New-Item -ItemType:Directory -Path:"D:\\Dev", "C:\\new" -Name sub', 'D:\\'), /ask the user to create it/i);

  assert.equal(await check('New-Item -ItemType Directory -Name newfolder', 'D:\\Dev\\project'), null);
  assert.equal(await check('New-Item -ItemType Directory -Path "D:\\Dev" -Name "sub"', 'D:\\'), null);
  assert.equal(await check('New-Item -ItemType:Directory -Path:"C:\\" -Name:"Users"'), null);
  assert.equal(await check('New-Item -ItemType Directory -ErrorAction SilentlyContinue -Path D:\\Dev\\sub', 'D:\\'), null);
});

test('preserves & and separators inside quotes and splits outside quotes', async () => {
  const blocked = [
    'New-Item -ItemType Directory -Path "C:\\new & folder\\child"',
    'New-Item -Path "C:\\new & folder" -ItemType Directory',
    "New-Item -ItemType:Directory -Path:'C:\\a & b\\c'",
    'mkdir "C:\\a;b\\c"',
    'echo "safe & sound" && ni -ItemType:Directory C:\\new',
    'New-Item -ItemType Directory -Path "C:\\a & b" && echo ok',
  ];
  for (const command of blocked) {
    assert.match(await check(command), /ask the user to create it/i, command);
  }

  const allowed = [
    'mkdir "D:\\Dev\\a & b"',
    "New-Item -ItemType Directory -Path 'C:\\Users\\foo & bar\\sub'",
    'echo "mkdir C:\\new"',
    'git commit -m "New-Item -ItemType Directory C:\\new"',
  ];
  for (const command of allowed) {
    assert.equal(await check(command), null, command);
  }
});

test('does not block non-directory New-Item or ni invocations', async () => {
  const allowed = [
    'New-Item C:\\new.txt',
    'New-Item -Path C:\\new.txt',
    'New-Item -ItemType File -Path C:\\new.txt',
    'New-Item -ItemType:File -Path C:\\new.txt',
    'New-Item -ItemType "File" -Name new.txt',
    'New-Item -Type SymbolicLink -Path C:\\link -Value D:\\target',
    'ni -ItemType File -Path C:\\new.txt',
    'ni -Path C:\\new.txt',
    'ninja C:\\new',
  ];
  for (const command of allowed) {
    assert.equal(await check(command, 'D:\\'), null, command);
  }
});

test('handles PowerShell and cmd wrapper invocations and script blocks', async () => {
  const blocked = [
    'powershell -NoProfile -Command "ni -ItemType:Directory -Path \'C:\\new\'"',
    'pwsh -c "New-Item -ItemType:\'Directory\' C:\\new"',
    'cmd /c mkdir C:\\new',
    'if ($true) { New-Item -ItemType Directory C:\\new }',
    '& { ni -ItemType Directory C:\\new }',
  ];
  for (const command of blocked) {
    assert.match(await check(command), /ask the user to create it/i, command);
  }
});
