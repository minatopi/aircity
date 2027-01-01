// Block tuples [axis, signed count, first block]. Preserve placement order
// because history patches and client selections address objects by index.
export function packBlocks(items){
  const packed=[];
  for(let i=0;i<items.length;){
    const first=items[i], next=items[i+1];
    if(!next || (first.type!=='block' && first.type!=='glass') || first.type!==next.type){
      packed.push(first);i++;continue;
    }
    const axis=['x','y','z'].find(k=>first[k]!==next[k]);
    const step=axis && next[axis]-first[axis];
    if(Math.abs(step)!==1){packed.push(first);i++;continue}
    const keys=Object.keys(first);
    if(keys.some(k=>!['type','x','y','z','angle','fence'].includes(k))){packed.push(first);i++;continue}
    let end=i+1;
    while(end<items.length){
      const item=items[end];
      if(item[axis]!==first[axis]+step*(end-i)||Object.keys(item).length!==keys.length||
         keys.some(k=>k!==axis&&item[k]!==first[k]))break;
      end++;
    }
    packed.push(end-i>1?[axis,step*(end-i),first]:first);
    i=end;
  }
  return packed;
}

export function encodeDome(dome){
  if(!dome.objects?.length)return JSON.stringify(dome);
  const objects=packBlocks(dome.objects);
  return JSON.stringify({...dome,objects,...(objects.length<dome.objects.length?{placementCount:dome.objects.length}:{})});
}

export function decodeDome(text){
  const dome=JSON.parse(text);
  if(dome.placementCount===undefined)return dome;
  const items=[];
  for(const entry of dome.objects){
    if(!Array.isArray(entry)){items.push(entry);continue}
    const [axis,count,first]=entry;
    if(!['x','y','z'].includes(axis)||!Number.isInteger(count)||Math.abs(count)>128)throw Error('Invalid block run');
    for(let n=0;n<Math.abs(count);n++)items.push({...first,[axis]:first[axis]+Math.sign(count)*n});
  }
  if(items.length!==dome.placementCount)throw Error('Invalid placement count');
  delete dome.placementCount;
  dome.objects=items;
  return dome;
}

// A client may opt in after the server has advertised run support.
// Limit expansion before allocating and only repeat scalar block properties.
export function unpackUpload(input){
  if(!Array.isArray(input?.runs)||input.objects!==undefined)return input;
  const objects=[];
  for(const entry of input.runs){
    if(!Array.isArray(entry)){objects.push(entry);continue}
    const [axis,count,first]=entry;
    if(entry.length!==3||!['x','y','z'].includes(axis)||!Number.isInteger(count)||
       Math.abs(count)<2||Math.abs(count)>128||!['block','glass'].includes(first?.type)||
       !Number.isFinite(first[axis])||Object.keys(first).some(k=>k!=='type'&&
         (!['x','y','z','angle','fence'].includes(k)||!Number.isFinite(first[k]))))return input;
    if(objects.length+Math.abs(count)>100000)return input;
    for(let n=0;n<Math.abs(count);n++)objects.push({...first,[axis]:first[axis]+Math.sign(count)*n});
  }
  return {...input,objects};
}
