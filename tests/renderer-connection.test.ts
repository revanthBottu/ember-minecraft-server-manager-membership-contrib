import { describe,expect,it } from 'vitest';
import { connectionAddress,connectionContext } from '../src/renderer/ServerConveniences';

describe('renderer connection addresses follow the actual bind',()=>{
  it.each(['127.0.0.1','127.0.1.1','localhost','::1','0:0:0:0:0:0:0:1'])('keeps loopback %s local-only',bind=>{
    const result=connectionContext(bind,25567,['192.168.1.8']);
    expect(result.kind).toBe('local');expect(result.network).toEqual([]);expect(result.address).toBe(connectionAddress(bind,25567));
  });
  it.each(['','0.0.0.0'])('offers localhost and IPv4 LAN addresses for wildcard %s',bind=>{
    const result=connectionContext(bind,25567,['192.168.1.8','192.168.1.8','2001:db8::4']);
    expect(result).toEqual({kind:'network',address:'localhost:25567',network:['192.168.1.8:25567']});
  });
  it('brackets IPv6 addresses for an IPv6 wildcard',()=>{
    expect(connectionContext('::',25567,['2001:db8::4']).network).toEqual(['[2001:db8::4]:25567']);
  });
  it.each([['192.168.1.8','192.168.1.8:25567'],['2001:db8::4','[2001:db8::4]:25567'],['[2001:db8::4]','[2001:db8::4]:25567']])('uses the specific bind %s without advertising loopback', (bind,address)=>{
    expect(connectionContext(bind,25567,['192.168.1.9'])).toEqual({kind:'specific',address,network:[]});
  });
  it('does not invent an address when properties are unavailable',()=>{
    expect(connectionContext(undefined,25567,['192.168.1.8'])).toEqual({kind:'unknown',address:undefined,network:[]});
  });
});
