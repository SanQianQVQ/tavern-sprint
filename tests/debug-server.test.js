import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mountDebugRoutes} from '../server/debug-logs.js';
test('HTTP finish logs use route patterns and export only this authenticated account',()=>{
    let middleware,read;mountDebugRoutes({use:fn=>middleware=fn,get:(path,fn)=>{assert.equal(path,'/debug');read=fn;}},{version:'0.1.21',activation:()=>({state:'failed',reason:'SECRET path/token'})});
    for(const [key,status] of [['a',500],['b',403],['a',200]]){
        const res=new EventEmitter();res.statusCode=status;
        middleware({user:{directories:{root:key}},method:'POST',url:'/config?token=SECRET',body:{secret:'SECRET'},route:{path:'/config'}},res,()=>{});res.emit('finish');
    }
    let value;read({user:{directories:{root:'a'}}},{json:body=>value=body});
    assert.equal(value.log.entries.length,1);assert.equal(value.log.entries[0].status,500);assert.equal(value.activation,'failed');assert.ok(!JSON.stringify(value).includes('SECRET'));
});
