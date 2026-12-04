import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import * as generation from '../scripts/generate.mjs';

const bundled = path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/python', process.platform === 'win32' ? 'python.exe' : 'bin/python3');
const python = process.env.NOVELAI_PYTHON || (fs.existsSync(bundled) ? bundled : process.platform === 'win32' ? 'python' : 'python3');

test('reference image selects img2img and preserves strength/noise including zero', () => {
  const config = generation.normalize({prompt:'watercolor cat',image_path:'work/cat.png',strength:0,noise:0,extra_noise_seed:7});
  const payload = generation.buildPayload(config, 12345, 'aGVsbG8=');
  assert.equal(payload.action, 'img2img');
  assert.equal(payload.parameters.image, 'aGVsbG8=');
  assert.equal(payload.parameters.strength, 0);
  assert.equal(payload.parameters.noise, 0);
  assert.equal(payload.parameters.extra_noise_seed, 7);
});

test('img2img requires an image and rejects conflicting actions and invalid strength/noise', () => {
  for (const extra of [
    {action:'img2img'}, {action:'infill'}, {action:'generate',image_path:'cat.png'},
    {image_path:'cat.png',strength:1.1}, {image_path:'cat.png',noise:-0.1},
    {image_path:'cat.png',extra_noise_seed:-1}, {strength:0.5},
  ]) assert.throws(() => generation.normalize({prompt:'cat',...extra}));
});

test('img2img builds V4 captions and derives noise seed from each batch seed', () => {
  const config = generation.normalize({prompt:'cat',image_path:'cat.png'});
  assert.throws(() => generation.buildPayload(config), /reference image/i);
  const payload = generation.buildPayload(config, 42, 'aGVsbG8=');
  assert.equal(payload.parameters.extra_noise_seed, 42);
  assert.equal(payload.parameters.strength, 0.7);
  assert.equal(payload.parameters.noise, 0);
  assert.equal(payload.parameters.v4_prompt.caption.base_caption, 'cat');
});

test('local JPEG in a Unicode path becomes a padded PNG with requested dimensions', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'novelai-img2img-'));
  try {
    const file = path.join(temp,'参考 图.jpg');
    const create = spawnSync(python,['-c','from PIL import Image; import sys; Image.new("RGB",(96,64),(40,90,200)).save(sys.argv[1],"JPEG")',file],{encoding:'utf8',windowsHide:true});
    assert.equal(create.status,0,create.stderr);
    const config = generation.normalize({prompt:'cat',image_path:file,width:128,height:128});
    const prepared = generation.prepareImage(config);
    const data = Buffer.from(prepared.base64,'base64');
    assert.equal(data.readUInt32BE(16),128);
    assert.equal(data.readUInt32BE(20),128);
    assert.deepEqual(data,prepared.data);
    assert.equal(generation.decodeImages(data)[0].extension,'.png');
    const output = path.join(temp,'prepared.png');
    fs.writeFileSync(output,data);
    const inspect = spawnSync(python,['-c','from PIL import Image; import sys; im=Image.open(sys.argv[1]); assert im.getpixel((0,0)) == (255,255,255); r,g,b=im.getpixel((64,64)); assert b>150 and r<80',output],{encoding:'utf8',windowsHide:true});
    assert.equal(inspect.status,0,inspect.stderr);
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
});

test('missing local image fails before a run directory is created', () => {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'novelai-missing-image-'));
  try {
    const config=generation.normalize({prompt:'cat',image_path:path.join(temp,'missing.png'),output_dir:path.join(temp,'outputs')});
    assert.throws(()=>generation.generate(config,'dummy-token',''),/reference image/i);
    assert.ok(!fs.existsSync(config.output_dir));
  } finally {fs.rmSync(temp,{recursive:true,force:true});}
});

test('img2img dry-run omits Base64, does not read credentials, and creates no output directory', t => {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'novelai-img2img-preview-'));
  const originalSpawn=childProcess.spawnSync;
  const log=t.mock.method(console,'log',()=>{});
  t.mock.method(childProcess,'spawnSync',(command,args,options)=>{
    assert.ok(!['curl','curl.exe','powershell.exe'].includes(command), 'No network or credential subprocess during dry-run');
    return originalSpawn(command,args,options);
  });
  syncBuiltinESMExports();
  try {
    const source=path.join(temp,'source.png');
    const create=originalSpawn(python,['-c','from PIL import Image; import sys; Image.new("RGB",(64,64),"red").save(sys.argv[1])',source],{encoding:'utf8',windowsHide:true});
    assert.equal(create.status,0,create.stderr);
    const file=path.join(temp,'request.json');
    const output=path.join(temp,'outputs');
    fs.writeFileSync(file,JSON.stringify({prompt:'watercolor cat',image_path:source,width:64,height:64,output_dir:output}));
    generation.main(['--request',file,'--dry-run']);
    const preview=JSON.parse(log.mock.calls[0].arguments[0]);
    assert.equal(preview.payload.action,'img2img');
    assert.match(preview.payload.parameters.image,/base64 PNG omitted/);
    assert.ok(!fs.existsSync(output));
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    fs.rmSync(temp,{recursive:true,force:true});
  }
});

test('img2img submission saves the exact prepared reference and keeps Base64 out of metadata', t => {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'novelai-img2img-save-'));
  const data=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=','base64');
  const prepared={data,base64:data.toString('base64')};
  t.mock.method(console,'log',()=>{});
  t.mock.method(console,'error',()=>{});
  t.mock.method(childProcess,'spawnSync',(command,args)=>{
    assert.equal(command,'curl');
    const requestFile=args[args.indexOf('--data-binary')+1].slice(1);
    const payload=JSON.parse(fs.readFileSync(requestFile,'utf8'));
    assert.equal(payload.action,'img2img');
    assert.equal(payload.parameters.image,prepared.base64);
    assert.equal(payload.parameters.strength,0.55);
    fs.writeFileSync(args[args.indexOf('--output')+1],data);
    return {status:0,stdout:'200',stderr:''};
  });
  syncBuiltinESMExports();
  try {
    const config=generation.normalize({prompt:'cat',image_path:'source.png',strength:0.55,output_dir:temp});
    const result=generation.generate(config,'dummy-token','',prepared);
    assert.equal(result.action,'img2img');
    assert.deepEqual(fs.readFileSync(result.reference_image),data);
    for (const name of ['request.json','result.json']) {
      const json=fs.readFileSync(path.join(result.directory,name),'utf8');
      assert.ok(!json.includes(prepared.base64));
      assert.ok(!json.includes('dummy-token'));
    }
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports();
    fs.rmSync(temp,{recursive:true,force:true});
  }
});
