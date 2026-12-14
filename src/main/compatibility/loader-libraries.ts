import { safePath } from '../files/safety';
import type { CompatibilityIssue, ModMetadata, ModRecord, ServerRecord } from '../../shared/types';
import { inspectJar, launchClassPath } from './metadata';
import { checkCompatibility } from './check';

type InstalledServer = Pick<ServerRecord,'kind'|'directory'|'loaderVersion'|'minecraftVersion'|'javaVersion'|'preserveFabricClientArtifacts'|'launch'>;

/** Resolve only nested JARs declared by the installed loader itself. They are
 * available for dependency selection, but do not belong to the editable mods folder. */
export async function fabricLoaderLibraries(server:InstalledServer):Promise<ModMetadata[]> {
  const version=server.loaderVersion;
  if(server.kind!=='fabric'||!version)return [];
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,119}$/.test(version))throw new Error('Invalid installed Fabric loader version.');
  const args=server.launch?.args,jar=args?.indexOf('-jar')??-1;
  if(!args||jar===-1||args[jar+1]!=='fabric-server-launch.jar')return [];
  const relative=`libraries/net/fabricmc/fabric-loader/${version}/fabric-loader-${version}.jar`;
  let loader:ModMetadata[];
  try {
    const file=await safePath(server.directory,relative);
    loader=await inspectJar(file,'fabric',server.minecraftVersion);
    if(!loader.some(mod=>mod.nested?.length))return [];
    const launch=await safePath(server.directory,'fabric-server-launch.jar');
    const paths=await launchClassPath(launch);
    if(!paths.includes(relative))return [];
  } catch(error) {
    // An imported server can use a different layout. Never infer library versions.
    if((error as NodeJS.ErrnoException).code==='ENOENT')return [];
    throw error;
  }
  const found=loader[0];
  if(loader.length!==1||found.id!=='fabricloader'||found.loader!=='fabric'||found.version!==version||found.environment==='client')
    throw new Error('The installed Fabric loader metadata does not match its configured version.');
  return found.nested??[];
}

export async function checkInstalledCompatibility(mods:ModRecord[],server:InstalledServer):Promise<CompatibilityIssue[]> {
  let libraries:ModMetadata[];
  try{libraries=await fabricLoaderLibraries(server);}
  catch(error){
    return [...checkCompatibility(mods,server),{severity:'error',code:'loader-metadata',message:`Could not inspect the installed loader: ${(error as Error).message}`}];
  }
  return checkCompatibility(mods,server,libraries);
}
