import { open } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Json } from '../ipc/contract';
import { record, type Data } from '../visuals/data';
import { string } from '../services/service-types';
import { Matrix4, Quaternion, Vector3 } from 'three';
import { findObject, parseDocument, safeName, type MeshBlock, type Model3DDocument, type Object3DRecord, type Skin3D } from './model';
import { composeTransform, identityMatrix, invertMatrix, matrixToTransform, multiplyMatrices, worldMatrixOf } from './scene-math';
import type * as AuthoringModule from './authoring';
import { createTexture, paintTexture, type TextureStroke } from './texture-edit';
import { decodeTgaToPng, inspectTextureImage } from './io';
import type { EvaluatedMesh } from './kernel';

let cachedAuthoring: typeof AuthoringModule | undefined;
function loadAuthoring(): typeof AuthoringModule {
  cachedAuthoring ??= require('./authoring') as typeof AuthoringModule;
  return cachedAuthoring;
}

type Evaluate = (doc:Model3DDocument,target:Object3DRecord)=>Promise<EvaluatedMesh|null>;
const numbers = (value:unknown,label:string):number[] => {
  if(!Array.isArray(value)||value.some(v=>typeof v!=='number'||!Number.isFinite(v)))throw new Error(`${label} must contain finite numbers.`);
  return [...value] as number[];
};
const required = (value:unknown,label:string):string => {const result=string(value);if(!result)throw new Error(`${label} is required.`);return result;};
function validateMesh(mesh:MeshBlock):void{
  const p=mesh.positions??[],indices=mesh.indices??[],count=p.length/3;
  if(!p.length||p.length%3||p.some(v=>!Number.isFinite(v))||count>1_000_000)throw new Error('Mesh positions must contain 1 to 1,000,000 finite vertices.');
  if(!indices.length||indices.length%3||indices.length>12_000_000||indices.some(v=>!Number.isInteger(v)||v<0||v>=count))throw new Error('Mesh indices must reference valid triangle vertices.');
  for(const [key,width]of [['normals',3],['uvs',2],['uvs1',2],['skinIndices',4],['skinWeights',4],['tangents',4]] as const){
    const values=mesh[key];if(values&&(values.length!==count*width||values.some(v=>!Number.isFinite(v))))throw new Error(`Mesh ${key} length or values are invalid.`);
  }
}
async function editableMesh(doc:Model3DDocument,target:Object3DRecord,fields:Data,evaluate:Evaluate):Promise<MeshBlock>{
  if(target.type!=='MESH'||!target.mesh)throw new Error('This operation needs a mesh object.');
  const source=doc.meshes[target.mesh];if(!source)throw new Error('Mesh datablock is missing.');
  if(fields.discard_surface_data===true){
    const stripped=structuredClone(source);
    for(const key of ['uvs','uvs1','tangents','colors','skinIndices','skinWeights','morphTargets','groups']as const)delete stripped[key];
    const newName=safeName(`${source.name}_geometry`,source.name,Object.keys(doc.meshes));stripped.name=newName;doc.meshes[newName]=stripped;target.mesh=newName;
    delete target.skin;delete target.morphInfluences;
    if(target.animation)delete target.animation.morph_weights;
    for(const clip of Object.values(doc.clips??{}))clip.tracks=clip.tracks.filter(t=>t.object!==target.name||t.path!=='weights');
    return editableMesh(doc,target,{...fields,discard_surface_data:false,bake_modifiers:true},evaluate);
  }
  const active=target.modifiers.some(m=>m.enabled);
  if(active&&fields.bake_modifiers!==true)throw new Error('Editing base vertices under active modifiers requires bake_modifiers=true.');
  let result:MeshBlock;
  if(source.primitive!==null||active){
    const evaluated=await evaluate(doc,target);if(!evaluated)throw new Error('The mesh has no evaluated geometry.');
    result={...source,primitive:null,primitiveParams:{},positions:Array.from(evaluated.positions),indices:Array.from(evaluated.indices),normals:Array.from(evaluated.normals)};
    for(const key of ['uvs','uvs1','skinIndices','skinWeights','tangents','colors'] as const){const value=evaluated[key];if(value)(result as unknown as Record<string,unknown>)[key]=Array.from(value);}
    if(active)target.modifiers=[];
  }else result=structuredClone(source);
  const references=doc.objects.filter(o=>o.mesh===target.mesh).length;
  if(references>1&&fields.edit_shared!==true){result.name=safeName(`${source.name}_edited`,source.name,Object.keys(doc.meshes));target.mesh=result.name;}
  validateMesh(result);return result;
}
function saveMesh(doc:Model3DDocument,target:Object3DRecord,mesh:MeshBlock):void{
  validateMesh(mesh);doc.meshes[mesh.name]=mesh;target.mesh=mesh.name;
}

/** Apply one bounded native authoring operation to a private document copy. */
export async function editModelDocument(input:Model3DDocument,verb:string,fields:Data,evaluate:Evaluate):Promise<{document:Model3DDocument;result:Json;readOnly?:boolean}>{
  const doc=structuredClone(input);
  if(verb==='model3d_mesh_edit'&&string(fields.action)==='bake_geometry'&&fields.discard_surface_data!==true)throw new Error('Geometry-only baking requires discard_surface_data=true.');
  if(verb==='model3d_texture'){
    doc.textures??={};const name=required(fields.name,'Texture name'),action=string(fields.action)||'create';
    if(action==='create'){
      if(doc.textures[name]&&fields.replace!==true)throw new Error('Texture exists; use replace=true to replace its pixels.');
      doc.textures[name]=createTexture(name,Number(fields.width??1024),Number(fields.height??1024),numbers(fields.color??[.8,.8,.8,1],'color'));
      return {document:doc,result:{texture:name,mimeType:'image/png'}};
    }
    if(action==='import'){
      const path=required(fields.path,'Texture file'),handle=await open(path,'r');let bytes:Buffer;
      try{const info=await handle.stat();if(!info.isFile()||info.size>24*1024*1024)throw new Error('Texture import needs a regular file of at most 24 MiB.');const buffer=Buffer.alloc(info.size);const result=await handle.read(buffer,0,buffer.length,0);if(result.bytesRead!==buffer.length)throw new Error('Texture file changed during import.');bytes=buffer;}finally{await handle.close();}
      const ext=extname(path).toLowerCase();
      if(ext==='.tga'){
        if(doc.textures[name]&&fields.replace!==true)throw new Error('Texture exists; use replace=true to replace it.');
        const decoded=decodeTgaToPng(bytes);
        doc.textures[name]={name,mimeType:'image/png',dataBase64:decoded.png.toString('base64'),width:decoded.width,height:decoded.height};
        return {document:doc,result:{texture:name,bytes:decoded.png.length,width:decoded.width,height:decoded.height}};
      }
      const mime=ext==='.png'?'image/png':['.jpg','.jpeg'].includes(ext)?'image/jpeg':null;
      if(!mime)throw new Error('Texture import supports PNG, JPEG and TGA files.');
      if(mime==='image/png'&&!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('Invalid PNG signature.');
      if(mime==='image/jpeg'&&!bytes.subarray(0,3).equals(Buffer.from([255,216,255])))throw new Error('Invalid JPEG signature.');
      if(doc.textures[name]&&fields.replace!==true)throw new Error('Texture exists; use replace=true to replace it.');
      const dimensions=inspectTextureImage(bytes,mime);
      doc.textures[name]={name,mimeType:mime,dataBase64:bytes.toString('base64'),...dimensions};return {document:doc,result:{texture:name,bytes:bytes.length,...dimensions}};
    }
    const source=doc.textures[name];if(!source)throw new Error(`No texture named '${name}'.`);
    if(action!=='paint')throw new Error(`Unsupported texture action '${action}'.`);
    const strokes=(Array.isArray(fields.strokes)?fields.strokes:[]).map(raw=>{const r=record(raw);return {uv:numbers(r.uv,'uv'),radius:Number(r.radius),color:numbers(r.color,'color'),strength:r.strength===undefined?undefined:Number(r.strength),mode:r.mode};});
    const painted=paintTexture(source,strokes as TextureStroke[]);doc.textures[name]=painted.texture;
    return {document:doc,result:{texture:name,pixelsChanged:painted.pixelsChanged}};
  }
  const { sculptMesh, unwrapMesh, evaluateGeometryGraph, createRig, rigFromObjects, bindSkin, deformSkinnedMesh, meshNormals } = loadAuthoring();
  if(verb==='model3d_geometry'){
    const name=required(fields.name,'Object name'),definition=record(fields.graph);
    const mesh=evaluateGeometryGraph(definition as unknown as Parameters<typeof evaluateGeometryGraph>[0],name);
    mesh.geometryGraph=structuredClone(definition) as Record<string,Json>;validateMesh(mesh);
    let target=findObject(doc,name);
    if(target&&target.type!=='MESH')throw new Error('Geometry output cannot replace a non-mesh object.');
    if(!target){target={name,type:'MESH',mesh:mesh.name,transform:{location:{x:0,y:0,z:0},rotationEuler:{x:0,y:0,z:0},scale:{x:1,y:1,z:1}},modifiers:[],visible:true};doc.objects.push(target);}
    else {
      const previous=target.mesh?doc.meshes[target.mesh]:undefined;
      if(target.skin||previous?.skinIndices||previous?.morphTargets?.length)throw new Error('A bound or morph-target mesh must be explicitly converted to geometry-only before replacing its graph.');
      if(target.modifiers.length&&fields.bake_modifiers!==true)throw new Error('Replacing a procedural mesh under modifiers requires bake_modifiers=true.');
      if(!mesh.materials.length&&previous)mesh.materials=previous.materials.slice();
      if(doc.objects.some(o=>o!==target&&o.mesh===mesh.name))mesh.name=safeName(`${name}_geometry`,name,Object.keys(doc.meshes));
    }
    target.modifiers=[];saveMesh(doc,target,mesh);
    return {document:doc,result:{name,vertices:mesh.positions!.length/3,triangles:mesh.indices!.length/3,nodes:Array.isArray(definition.nodes)?definition.nodes.length:0}};
  }
  if(verb==='model3d_rig'){
    const action=string(fields.action);doc.skins??={};
    if(action==='inspect'){
      const requestedSkin=string(fields.skin);
      const filterText=string(fields.filter).toLowerCase();
      const skinEntries=requestedSkin
        ?(()=>{const s=doc.skins![requestedSkin];if(!s)throw new Error(`No skin named '${requestedSkin}'.`);return [[requestedSkin,s]] as Array<[string,Skin3D]>;})()
        :Object.entries(doc.skins);
      const round6=(v:number):number=>Math.round(v*1e6)/1e6;
      const skinsReport=skinEntries.map(([sName,s])=>{
        const boundMeshes=doc.objects.filter(o=>o.type==='MESH'&&o.skin===sName).map(o=>o.name);
        const refMeshWorld=boundMeshes[0]?worldMatrixOf(doc,boundMeshes[0]):identityMatrix();
        const jointSet=new Set(s.joints);
        const childCounts=new Map<string,number>();
        for(const j of s.joints){const p=findObject(doc,j)?.parent;if(p&&jointSet.has(p))childCounts.set(p,(childCounts.get(p)??0)+1);}
        const depthOf=(j:string):number=>{let d=0,cur=findObject(doc,j)?.parent;const seen=new Set<string>([j]);while(cur&&jointSet.has(cur)&&!seen.has(cur)){seen.add(cur);d++;cur=findObject(doc,cur)?.parent;}return d;};
        const joints=s.joints.map((jName,idx)=>{
          const obj=findObject(doc,jName);
          const worldMat=obj?worldMatrixOf(doc,jName):identityMatrix();
          const ibm=s.inverseBindMatrices.slice(idx*16,idx*16+16);
          const bindWorld=ibm.length===16?multiplyMatrices(refMeshWorld,invertMatrix(ibm)):worldMat;
          const trs=obj?matrixToTransform(composeTransform(obj.transform)):matrixToTransform(identityMatrix());
          return {
            index:idx,
            name:jName,
            parent:obj?.parent??null,
            depth:depthOf(jName),
            childrenCount:childCounts.get(jName)??0,
            worldHead:[round6(worldMat[12]!),round6(worldMat[13]!),round6(worldMat[14]!)],
            bindWorldHead:[round6(bindWorld[12]!),round6(bindWorld[13]!),round6(bindWorld[14]!)],
            localLocation:[round6(trs.location.x),round6(trs.location.y),round6(trs.location.z)],
            localQuaternion:(trs.rotationQuaternion??[0,0,0,1]).map(round6),
          };
        }).filter(j=>!filterText||j.name.toLowerCase().includes(filterText));
        return {name:sName,skeleton:s.skeleton??null,boundMeshes,jointCount:s.joints.length,matchedJoints:joints.length,joints};
      });
      return {document:doc,readOnly:true,result:{skinCount:Object.keys(doc.skins).length,skins:skinsReport}};
    }
    if(action==='create'){
      const skinName=required(fields.skin??fields.name,'Skin name');
      if(doc.skins[skinName])throw new Error(`Skin '${skinName}' already exists.`);
      const bones=(Array.isArray(fields.bones)?fields.bones:[]).map(raw=>{const b=record(raw);const vector=(v:unknown)=>{if(v===undefined)return undefined;const r=numbers(v,'bone vector');if(r.length!==3)throw new Error('A bone vector needs three components.');return {x:r[0]!,y:r[1]!,z:r[2]!};};return {name:required(b.name,'Bone name'),parent:string(b.parent)||undefined,position:vector(b.position),rotationEuler:vector(b.rotation_euler??b.rotationEuler),rotationQuaternion:b.rotation_quaternion===undefined?undefined:numbers(b.rotation_quaternion,'bone quaternion'),scale:vector(b.scale)};});
      const rig=createRig(bones as unknown as Parameters<typeof createRig>[0],skinName);
      if(rig.objects.some(o=>findObject(doc,o.name)))throw new Error('A rig bone name collides with an existing scene object.');
      doc.objects.push(...rig.objects);doc.skins[skinName]=rig.skin;
      return {document:doc,result:{skin:skinName,bones:rig.objects.map(o=>o.name)}};
    }
    if(action==='pose'){
      const explicitSkin=string(fields.skin);
      const skinKeys=Object.keys(doc.skins);
      const defaultSkin=explicitSkin?doc.skins[explicitSkin]:skinKeys.length===1?doc.skins[skinKeys[0]!]:undefined;
      if(explicitSkin&&!defaultSkin)throw new Error(`No skin named '${explicitSkin}'.`);
      const resolveBoneSkin=(boneName:string):Skin3D=>{
        if(defaultSkin){if(!defaultSkin.joints.includes(boneName))throw new Error(`'${boneName}' is not a bone of this rig.`);return defaultSkin;}
        const found=Object.values(doc.skins!).find(s=>s.joints.includes(boneName));
        if(!found)throw new Error(`'${boneName}' is not a bone of any scene rig.`);
        return found;
      };
      const trsFromMatrix=(m:number[]):Object3DRecord['transform']=>{const trs=matrixToTransform(m);delete trs.matrix;return trs;};
      const resetJointToBind=(s:Skin3D,jointName:string):void=>{
        const idx=s.joints.indexOf(jointName);if(idx<0)return;
        const target=findObject(doc,jointName);if(!target)return;
        const refMesh=doc.objects.find(o=>o.type==='MESH'&&o.skin===s.name);
        const meshWorld=refMesh?worldMatrixOf(doc,refMesh.name):identityMatrix();
        const bindWorld=multiplyMatrices(meshWorld,invertMatrix(s.inverseBindMatrices.slice(idx*16,idx*16+16)));
        const parentWorld=target.parent?worldMatrixOf(doc,target.parent):identityMatrix();
        target.transform=trsFromMatrix(multiplyMatrices(invertMatrix(parentWorld),bindWorld));
      };
      const touched=new Set<string>();
      if(fields.reset_to_bind===true){
        const skinsToReset=defaultSkin?[defaultSkin]:Object.values(doc.skins);
        if(!skinsToReset.length)throw new Error('Scene contains no rigs to reset.');
        for(const resetSkin of skinsToReset){
          const ordered:string[]=[],seen=new Set<string>(),jointSet=new Set(resetSkin.joints);
          const visit=(j:string):void=>{if(seen.has(j)||!jointSet.has(j))return;const p=findObject(doc,j)?.parent;if(p&&jointSet.has(p))visit(p);seen.add(j);ordered.push(j);};
          resetSkin.joints.forEach(visit);
          for(const j of ordered){resetJointToBind(resetSkin,j);touched.add(j);}
        }
      }
      const parseAxisAngle=(raw:unknown,label:string):{axis:Vector3;angleRad:number}=>{
        const r=record(raw);const ax=numbers(r.axis,`${label}.axis`);
        if(ax.length!==3||Math.hypot(ax[0]!,ax[1]!,ax[2]!)<1e-12)throw new Error(`${label}.axis must be a nonzero 3D vector.`);
        const angleRad=r.angle_rad!==undefined?Number(r.angle_rad):r.angle_deg!==undefined?(Number(r.angle_deg)*Math.PI)/180:NaN;
        if(!Number.isFinite(angleRad))throw new Error(`${label} requires finite angle_deg or angle_rad.`);
        return {axis:new Vector3(ax[0]!,ax[1]!,ax[2]!).normalize(),angleRad};
      };
      const poses=(Array.isArray(fields.poses)?fields.poses:[]).map(record);
      for(const pose of poses){
        const name=required(pose.name,'Bone name');
        const boneSkin=resolveBoneSkin(name);
        const target=findObject(doc,name)!;
        if(pose.reset_to_bind===true)resetJointToBind(boneSkin,name);
        if(pose.rotation_quaternion!==undefined||pose.rotation_euler!==undefined||pose.location!==undefined||pose.scale!==undefined){
          if(target.transform.matrix)target.transform=trsFromMatrix(target.transform.matrix);
        }
        if(pose.rotation_quaternion!==undefined){const q=numbers(pose.rotation_quaternion,'rotation_quaternion');if(q.length!==4||Math.hypot(...q)<1e-8)throw new Error('A bone quaternion needs four nonzero finite components.');const length=Math.hypot(...q);target.transform.rotationQuaternion=q.map(v=>v/length);}
        if(pose.rotation_euler!==undefined){const r=numbers(pose.rotation_euler,'rotation_euler');if(r.length!==3)throw new Error('A bone rotation needs three components.');target.transform.rotationEuler={x:r[0]!,y:r[1]!,z:r[2]!};delete target.transform.rotationQuaternion;}
        if(pose.location!==undefined){const r=numbers(pose.location,'location');if(r.length!==3)throw new Error('A bone position needs three components.');target.transform.location={x:r[0]!,y:r[1]!,z:r[2]!};}
        if(pose.scale!==undefined){const r=numbers(pose.scale,'scale');if(r.length!==3||r.some(v=>Math.abs(v)<1e-8))throw new Error('A bone scale needs three nonzero finite components.');target.transform.scale={x:r[0]!,y:r[1]!,z:r[2]!};}
        if(pose.local_axis_angle!==undefined){
          const {axis,angleRad}=parseAxisAngle(pose.local_axis_angle,'local_axis_angle');
          const curTrs=matrixToTransform(composeTransform(target.transform));
          const curQ=new Quaternion(...(curTrs.rotationQuaternion??[0,0,0,1]) as [number,number,number,number]);
          curQ.multiply(new Quaternion().setFromAxisAngle(axis,angleRad)).normalize();
          target.transform={location:curTrs.location,rotationEuler:curTrs.rotationEuler,rotationQuaternion:curQ.toArray(),scale:curTrs.scale};
        }
        if(pose.world_axis_angle!==undefined){
          const {axis,angleRad}=parseAxisAngle(pose.world_axis_angle,'world_axis_angle');
          const curWorld=new Matrix4().fromArray(worldMatrixOf(doc,name));
          const pivotX=curWorld.elements[12]!,pivotY=curWorld.elements[13]!,pivotZ=curWorld.elements[14]!;
          curWorld.setPosition(0,0,0);
          curWorld.premultiply(new Matrix4().makeRotationAxis(axis,angleRad));
          curWorld.setPosition(pivotX,pivotY,pivotZ);
          const parentWorld=target.parent?worldMatrixOf(doc,target.parent):identityMatrix();
          target.transform=trsFromMatrix(multiplyMatrices(invertMatrix(parentWorld),curWorld.toArray()));
        }
        if(pose.delta_location!==undefined){
          const d=numbers(pose.delta_location,'delta_location');if(d.length!==3)throw new Error('delta_location needs three components.');
          if(target.transform.matrix)target.transform=trsFromMatrix(target.transform.matrix);
          target.transform.location={x:target.transform.location.x+d[0]!,y:target.transform.location.y+d[1]!,z:target.transform.location.z+d[2]!};
        }
        if(pose.world_delta_location!==undefined){
          const d=numbers(pose.world_delta_location,'world_delta_location');if(d.length!==3)throw new Error('world_delta_location needs three components.');
          const curWorld=worldMatrixOf(doc,name).slice();
          curWorld[12]!+=d[0]!;curWorld[13]!+=d[1]!;curWorld[14]!+=d[2]!;
          const parentWorld=target.parent?worldMatrixOf(doc,target.parent):identityMatrix();
          target.transform=trsFromMatrix(multiplyMatrices(invertMatrix(parentWorld),curWorld));
        }
        touched.add(name);
      }
      return {document:doc,result:{skin:defaultSkin?.name??null,posed:[...touched]}};
    }
    if(action==='bake_pose'){
      const requestedMesh=string(fields.name);
      const requestedSkin=string(fields.skin);
      const keepRig=fields.keep_rig===true;
      const splitByMaterial=fields.split_by_material===true;
      let targets:Object3DRecord[];
      if(requestedMesh){
        const obj=findObject(doc,requestedMesh);
        if(!obj||obj.type!=='MESH')throw new Error(`No mesh object named '${requestedMesh}'.`);
        if(!obj.skin)throw new Error(`Mesh '${requestedMesh}' is not bound to a skin.`);
        targets=[obj];
      }else if(requestedSkin){
        if(!doc.skins[requestedSkin])throw new Error(`No skin named '${requestedSkin}'.`);
        targets=doc.objects.filter(o=>o.type==='MESH'&&o.skin===requestedSkin);
        if(!targets.length)throw new Error(`No mesh objects are bound to skin '${requestedSkin}'.`);
      }else{
        targets=doc.objects.filter(o=>o.type==='MESH'&&Boolean(o.skin));
        if(!targets.length)throw new Error('No bound mesh objects exist in the scene to bake.');
      }
      const bakedNames:string[]=[];
      const splitCreated:string[]=[];
      for(const meshObj of targets){
        const s=doc.skins[meshObj.skin!];if(!s)throw new Error(`Skin '${meshObj.skin}' is missing.`);
        const rig=rigFromObjects(s,doc.objects);
        const meshWorld=worldMatrixOf(doc,meshObj.name);
        const editable=await editableMesh(doc,meshObj,fields,evaluate);
        const deformed=deformSkinnedMesh(editable,rig,{meshWorldMatrix:meshWorld,morphInfluences:meshObj.morphInfluences,keepSkin:keepRig});
        delete deformed.morphTargets;
        delete meshObj.morphInfluences;
        if(meshObj.animation)delete meshObj.animation.morph_weights;
        for(const clip of Object.values(doc.clips??{}))clip.tracks=clip.tracks.filter(t=>t.object!==meshObj.name||t.path!=='weights');

        if(keepRig){
          const newIbms:number[]=[];
          for(const jName of s.joints)newIbms.push(...multiplyMatrices(invertMatrix(worldMatrixOf(doc,jName)),meshWorld));
          const sharedSkin=doc.objects.some(o=>o!==meshObj&&o.skin===s.name);
          if(sharedSkin){
            const bakedSkinName=safeName(`${s.name}_${meshObj.name}`,s.name,Object.keys(doc.skins));
            doc.skins[bakedSkinName]={...s,name:bakedSkinName,inverseBindMatrices:newIbms};
            meshObj.skin=bakedSkinName;
          }else{
            s.inverseBindMatrices=newIbms;
          }
          saveMesh(doc,meshObj,deformed);
          bakedNames.push(meshObj.name);
        }else{
          delete meshObj.skin;
          if(splitByMaterial&&deformed.groups&&deformed.groups.length>1){
            // Split each material group into its own compacted single-material mesh object
            const groups=[...deformed.groups].filter(g=>g.count>0);
            let firstAssigned=false;
            for(const group of groups){
              const matName=deformed.materials[group.materialIndex];
              const remap=new Map<number,number>();
              const subPos:number[]=[],subNrm:number[]=[],subUv0:number[]=[],subUv1:number[]=[],subTan:number[]=[],subCol:number[]=[],subIdx:number[]=[];
              for(let i=group.start;i<group.start+group.count;i++){
                const oldV=deformed.indices![i]!;
                let newV=remap.get(oldV);
                if(newV===undefined){
                  newV=subPos.length/3;remap.set(oldV,newV);
                  subPos.push(deformed.positions![oldV*3]!,deformed.positions![oldV*3+1]!,deformed.positions![oldV*3+2]!);
                  if(deformed.normals)subNrm.push(deformed.normals[oldV*3]!,deformed.normals[oldV*3+1]!,deformed.normals[oldV*3+2]!);
                  if(deformed.uvs)subUv0.push(deformed.uvs[oldV*2]!,deformed.uvs[oldV*2+1]!);
                  if(deformed.uvs1)subUv1.push(deformed.uvs1[oldV*2]!,deformed.uvs1[oldV*2+1]!);
                  if(deformed.tangents)subTan.push(deformed.tangents[oldV*4]!,deformed.tangents[oldV*4+1]!,deformed.tangents[oldV*4+2]!,deformed.tangents[oldV*4+3]!);
                  if(deformed.colors)subCol.push(deformed.colors[oldV*4]!,deformed.colors[oldV*4+1]!,deformed.colors[oldV*4+2]!,deformed.colors[oldV*4+3]!);
                }
                subIdx.push(newV);
              }
              const partSuffix=matName||`Part_${group.materialIndex+1}`;
              if(!firstAssigned){
                firstAssigned=true;
                const partMesh:MeshBlock={
                  name:deformed.name,primitive:null,primitiveParams:{},positions:subPos,indices:subIdx,
                  ...(subNrm.length?{normals:subNrm}:{}),...(subUv0.length?{uvs:subUv0}:{}),...(subUv1.length?{uvs1:subUv1}:{}),
                  ...(subTan.length?{tangents:subTan}:{}),...(subCol.length?{colors:subCol}:{}),
                  materials:matName?[matName]:[],
                };
                saveMesh(doc,meshObj,partMesh);
                bakedNames.push(meshObj.name);
              }else{
                const partObjName=safeName(`${meshObj.name}_${partSuffix}`,meshObj.name,doc.objects.map(o=>o.name));
                const partMeshName=safeName(partObjName,partObjName,Object.keys(doc.meshes));
                const partMesh:MeshBlock={
                  name:partMeshName,primitive:null,primitiveParams:{},positions:subPos,indices:subIdx,
                  ...(subNrm.length?{normals:subNrm}:{}),...(subUv0.length?{uvs:subUv0}:{}),...(subUv1.length?{uvs1:subUv1}:{}),
                  ...(subTan.length?{tangents:subTan}:{}),...(subCol.length?{colors:subCol}:{}),
                  materials:matName?[matName]:[],
                };
                validateMesh(partMesh);doc.meshes[partMeshName]=partMesh;
                doc.objects.push({
                  name:partObjName,type:'MESH',mesh:partMeshName,
                  ...(meshObj.parent?{parent:meshObj.parent}:{}),
                  transform:structuredClone(meshObj.transform),modifiers:[],visible:meshObj.visible,
                });
                splitCreated.push(partObjName);
              }
            }
          }else{
            saveMesh(doc,meshObj,deformed);
            bakedNames.push(meshObj.name);
          }
        }
      }
      if(!keepRig&&fields.remove_unused_rig===true){
        const usedSkins=new Set(doc.objects.map(o=>o.skin).filter((v):v is string=>Boolean(v)));
        for(const sKey of Object.keys(doc.skins))if(!usedSkins.has(sKey))delete doc.skins[sKey];
        const activeJoints=new Set(Object.values(doc.skins).flatMap(s=>[...s.joints,...(s.skeleton?[s.skeleton]:[])]));
        let removed=true;
        while(removed){
          removed=false;
          const parented=new Set(doc.objects.map(o=>o.parent).filter((v):v is string=>Boolean(v)));
          const before=doc.objects.length;
          doc.objects=doc.objects.filter(o=>!(o.type==='EMPTY'&&o.joint&&!activeJoints.has(o.name)&&!parented.has(o.name)));
          if(doc.objects.length<before){
            removed=true;
            const live=new Set(doc.objects.map(o=>o.name));
            for(const clip of Object.values(doc.clips??{}))clip.tracks=clip.tracks.filter(t=>live.has(t.object));
          }
        }
      }
      const validated=parseDocument(doc);
      return {document:validated,result:{baked:bakedNames,keepRig,...(splitCreated.length?{splitObjects:splitCreated}:{})}};
    }
    const skinName=required(fields.skin??fields.name,'Skin name');
    const skin=doc.skins[skinName];if(!skin)throw new Error(`No skin named '${skinName}'.`);
    const target=findObject(doc,required(fields.name,'Mesh object'));if(!target)throw new Error('Mesh object does not exist.');
    const mesh=await editableMesh(doc,target,fields,evaluate);
    if(action==='bind'){
      const rig=rigFromObjects(skin,doc.objects);
      const result=bindSkin(mesh,rig,{meshWorldMatrix:worldMatrixOf(doc,target.name),maxInfluences:4,falloff:Number(fields.falloff??2)});
      const boundSkinName=safeName(`${skinName}_${target.name}`,skinName,Object.keys(doc.skins));doc.skins[boundSkinName]={...result.skin,name:boundSkinName};
      saveMesh(doc,target,result.mesh);target.skin=boundSkinName;
      return {document:doc,result:{name:target.name,skin:boundSkinName,vertices:mesh.positions!.length/3}};
    }
    if(action==='set_weights'){
      if(target.skin!==skinName||!mesh.skinIndices||!mesh.skinWeights)throw new Error('Bind this mesh to the selected skin first.');
      const values=(Array.isArray(fields.weights)?fields.weights:[]).map(record);
      if(!values.length||values.length>100000)throw new Error('Weight painting needs 1 to 100,000 vertex entries.');
      for(const value of values){
        const vertex=Number(value.vertex),joints=numbers(value.joints,'joints'),weights=numbers(value.weights,'weights');
        if(!Number.isInteger(vertex)||vertex<0||vertex>=mesh.positions!.length/3||joints.length!==weights.length||joints.length<1||joints.length>4||joints.some(j=>!Number.isInteger(j)||j<0||j>=skin.joints.length)||weights.some(w=>w<0)||weights.reduce((a,b)=>a+b,0)<=0)throw new Error('Invalid vertex skin weights.');
        const total=weights.reduce((a,b)=>a+b,0);for(let i=0;i<4;i++){mesh.skinIndices[vertex*4+i]=joints[i]??0;mesh.skinWeights[vertex*4+i]=(weights[i]??0)/total;}
      }
      saveMesh(doc,target,mesh);return {document:doc,result:{name:target.name,paintedVertices:values.length}};
    }
    throw new Error(`Unsupported rig action '${action}'.`);
  }
  const name=required(fields.name,'Mesh object');let target=findObject(doc,name);
  if(verb==='model3d_mesh_edit'&&!target&&string(fields.action)==='create'){
    target={name,type:'MESH',mesh:safeName(name,name,Object.keys(doc.meshes)),transform:{location:{x:0,y:0,z:0},rotationEuler:{x:0,y:0,z:0},scale:{x:1,y:1,z:1}},modifiers:[],visible:true};
    const mesh:MeshBlock={name:target.mesh!,primitive:null,primitiveParams:{},positions:numbers(fields.positions,'positions'),indices:numbers(fields.indices,'indices'),materials:Array.isArray(fields.materials)?fields.materials.map(String):[]};
    for(const key of ['normals','uvs','uvs1','tangents','colors','skinIndices','skinWeights']as const)if(fields[key]!==undefined)mesh[key]=numbers(fields[key],key);
    if(fields.groups!==undefined)mesh.groups=structuredClone(fields.groups) as MeshBlock['groups'];if(fields.morphTargets!==undefined)mesh.morphTargets=structuredClone(fields.morphTargets) as MeshBlock['morphTargets'];
    validateMesh(mesh);doc.objects.push(target);doc.meshes[mesh.name]=mesh;return {document:doc,result:{name,vertices:mesh.positions!.length/3,triangles:mesh.indices!.length/3}};
  }
  if(!target)throw new Error(`No mesh object named '${name}'.`);
  let mesh=await editableMesh(doc,target,fields,evaluate);let extra:Record<string,Json>={};
  if(verb==='model3d_sculpt'){
    const strokes=(Array.isArray(fields.strokes)?fields.strokes:[]).map(raw=>{const s=record(raw);const vec=(v:unknown)=>{const r=numbers(v,'brush vector');if(r.length!==3)throw new Error('A brush vector needs three components.');return {x:r[0]!,y:r[1]!,z:r[2]!};};return {brush:s.brush,point:vec(s.point),radius:Number(s.radius),strength:Number(s.strength),normal:s.normal===undefined?undefined:vec(s.normal),delta:s.delta===undefined?undefined:vec(s.delta)};});
    const result=sculptMesh(mesh,strokes as Parameters<typeof sculptMesh>[1]);mesh=result.mesh;extra={affectedVertices:result.affectedVertices};
  }else if(verb==='model3d_uv'){
    const result=unwrapMesh(mesh,{...record(fields.options),method:string(fields.method)||'unwrap'} as Parameters<typeof unwrapMesh>[1]);mesh=result.mesh;extra={islands:result.islands as unknown as Json,seams:result.seams as unknown as Json};
  }else if(verb==='model3d_mesh_edit'){
    for(const key of ['positions','indices','normals','uvs','uvs1','tangents','colors','skinIndices','skinWeights']as const)if(fields[key]!==undefined)mesh[key]=numbers(fields[key],key);
    if(fields.groups!==undefined)mesh.groups=structuredClone(fields.groups) as MeshBlock['groups'];if(fields.morphTargets!==undefined)mesh.morphTargets=structuredClone(fields.morphTargets) as MeshBlock['morphTargets'];
    if(fields.materials!==undefined){if(!Array.isArray(fields.materials))throw new Error('materials must be a list of names.');mesh.materials=fields.materials.map(String);}
    if(fields.positions!==undefined||fields.indices!==undefined){validateMesh(mesh);if(fields.normals===undefined)mesh.normals=meshNormals(mesh.positions!,mesh.indices!);if(fields.tangents===undefined)delete mesh.tangents;}
    else if(fields.uvs!==undefined&&fields.tangents===undefined)delete mesh.tangents;
    delete mesh.geometryGraph;
  }else throw new Error(`Unknown authoring verb '${verb}'.`);
  saveMesh(doc,target,mesh);
  // Re-validate the enriched document before the host publishes a new version.
  const validated=parseDocument(doc);return {document:validated,result:{name,vertices:mesh.positions!.length/3,triangles:mesh.indices!.length/3,...extra}};
}
