// 1.24 (v207) fake adbd for the JVM test of SelfAdbProbe.installStream (the streamed self-update). It checks what a
// real adbd + «cmd package install -S» would: the exact command, the ADB flow control (never a second WRTE before
// the OKAY of the first), payloads ≤ the announced max, the byte count and the bytes themselves (same generator as
// UpdateTest.apk). Modes: ok | fail | partial (device closes the stream half way) | drop (connection lost half way)
//   | stall (no more OKAY half way) | downgrade | dropafter (all bytes, then the connection is lost before the answer)
//   | bigmax (device max 1 MB → 64 KB chunks) | smallmax (device max 512) | chatty (device output every second, no OKAY)
//   | badokay (an OKAY for another stream) | warn (a warning line before «Success») | droplast (connection lost after the
//   last chunk, before its OKAY) | noacklast (last chunk never acknowledged) | answerbeforeokay (Success + CLSE before the
//   last OKAY) | foreign (a WRTE for another stream id) | postodd (an unexpected packet after the last byte)
//   | blind (stops reading the socket: the client's write blocks → its watchdog)
//   node android-tv/test/fake-adbd-install.mjs <port> <mode> <bytes>
import net from 'node:net'; import crypto from 'node:crypto';
const port = Number(process.argv[2]); const mode = process.argv[3] || 'ok'; const N = Number(process.argv[4] || 0);
const MAXDATA = mode === 'bigmax' ? 1048576 : mode === 'smallmax' ? 512 : 4096;
let maxSeen = 0;
const C = {CNXN:0x4e584e43,AUTH:0x48545541,OPEN:0x4e45504f,OKAY:0x59414b4f,CLSE:0x45534c43,WRTE:0x45545257};
const msg=(cmd,a0,a1,data=Buffer.alloc(0))=>{const h=Buffer.alloc(24);let s=0;for(const b of data)s+=b;h.writeUInt32LE(cmd,0);h.writeUInt32LE(a0>>>0,4);h.writeUInt32LE(a1>>>0,8);h.writeUInt32LE(data.length,12);h.writeUInt32LE(s>>>0,16);h.writeUInt32LE((~cmd)>>>0,20);return Buffer.concat([h,data]);};
const expected = Buffer.alloc(N); for (let i = 0; i < N; i++) expected[i] = (i * 31 + 7) & 0xff;
const die = (why, code) => { console.log(why); process.exit(code); };
net.createServer(sock=>{let buf=Buffer.alloc(0);const token=crypto.randomBytes(20);let got=[];let total=0;let outstanding=false;let open=false;let stalled=false;
  const send=(...a)=>sock.write(msg(...a));
  sock.on('data',d=>{buf=Buffer.concat([buf,d]);while(buf.length>=24){const len=buf.readUInt32LE(12);if(buf.length<24+len)return;
    const cmd=buf.readUInt32LE(0),a0=buf.readUInt32LE(4),a1=buf.readUInt32LE(8),data=Buffer.from(buf.subarray(24,24+len));
    let s=0;for(const b of data)s+=b; if((s>>>0)!==buf.readUInt32LE(16)||((~cmd)>>>0)!==buf.readUInt32LE(20)) die('BAD_CHECKSUM',3);
    buf=buf.subarray(24+len);
    if(cmd===C.CNXN){send(C.AUTH,1,0,token);}
    else if(cmd===C.AUTH&&a0===2){send(C.AUTH,1,0,crypto.randomBytes(20));}
    else if(cmd===C.AUTH&&a0===3){send(C.CNXN,0x01000001,MAXDATA,Buffer.from('device::features=cmd\0'));}
    else if(cmd===C.OPEN){const c=data.toString();console.log('OPEN',JSON.stringify(c));
      if(c!==`exec:cmd package install -r -S ${N}\0`) die('WRONG_COMMAND',4);
      open=true;send(C.OKAY,77,a0);}
    else if(cmd===C.WRTE){
      if(!open||a1!==77) die('WRTE_WRONG_STREAM',5);
      if(outstanding) die('FLOW_CONTROL_VIOLATION',6);
      if(data.length>MAXDATA) die('PAYLOAD_TOO_LARGE',7);
      if(total+data.length>N) die('MORE_THAN_DECLARED',8);
      got.push(data);total+=data.length;outstanding=true;maxSeen=Math.max(maxSeen,data.length);
      if(total===N&&mode==='droplast'){console.log('DROPPED_BEFORE_LAST_OKAY');sock.destroy();return;}
      if(total===N&&mode==='noacklast'){console.log('NO_ACK_LAST');return;}
      if(total===N&&mode==='answerbeforeokay'){send(C.WRTE,77,1,Buffer.from('Success\n'));send(C.CLSE,77,1);console.log('ANSWER_BEFORE_LAST_OKAY');return;}
      if(total>=N/2&&mode==='foreign'){send(C.WRTE,77,5,Buffer.from('other stream\n'));console.log('FOREIGN_WRTE');return;}
      if(total>=65536&&mode==='blind'){if(!sock.blind){sock.blind=true;sock.pause();console.log('STOPPED_READING');let k=0;const t=setInterval(()=>{if(++k>20000)return clearInterval(t);send(C.OKAY,77,1);},1);}return;}
      if(total>=N/2&&mode==='chatty'){if(!sock.chat){sock.chat=setInterval(()=>send(C.WRTE,77,1,Buffer.from('still working\n')),1000);console.log('CHATTY_HALF_WAY',total);}return;}
      if(mode==='badokay'&&total>=N/2){setTimeout(()=>{outstanding=false;send(C.OKAY,77,999);},3);return;}
      if(total>=N/2&&mode==='partial'){send(C.WRTE,77,1,Buffer.from('Error: stream closed early\n'));send(C.CLSE,77,1);console.log('CLOSED_HALF_WAY',total);return;}
      if(total>=N/2&&mode==='drop'){console.log('DROPPED_HALF_WAY',total);sock.destroy();return;}
      if(total>=N/2&&mode==='stall'){if(!stalled)console.log('STALLED_HALF_WAY',total);stalled=true;return;}
      setTimeout(()=>{outstanding=false;send(C.OKAY,77,1);
        if(total===N){const all=Buffer.concat(got);const same=all.equals(expected);console.log('RECEIVED',total,same?'BYTES_OK':'BYTES_DIFFER','MAXCHUNK',maxSeen);
          if(mode==='dropafter'){console.log('DROPPED_AFTER_LAST_BYTE');setTimeout(()=>sock.destroy(),20);return;}
          if(mode==='postodd'){console.log('ODD_PACKET_AFTER');setTimeout(()=>send(0x434e5953,77,1),20);return;}
          const answer=!same?'Failure [INSTALL_PARSE_FAILED_NOT_APK: corrupt]\n':mode==='fail'?'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Package gr.hotelcorali.tv signatures do not match previously installed version]\n':mode==='downgrade'?'Failure [INSTALL_FAILED_VERSION_DOWNGRADE]\n':mode==='warn'?'WARNING: linker: unused DT entry\nSuccess\n':'Success\n';
          setTimeout(()=>{send(C.WRTE,77,1,Buffer.from(answer));},50);}},3);}
    else if(cmd===C.OKAY){ if(total===N) send(C.CLSE,77,1); }
    else if(cmd===C.CLSE){}
  }});
  sock.on('error',()=>{});
}).listen(port,'127.0.0.1',()=>console.log('listening',port,mode,N));
