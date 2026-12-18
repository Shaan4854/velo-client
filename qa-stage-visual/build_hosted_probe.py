from pathlib import Path
import subprocess, zipfile, json, sys
p=Path(sys.argv[1])
source=r'''
package qa.dot;
import java.lang.reflect.*;
import java.nio.file.*;
import java.util.function.Consumer;
import net.fabricmc.api.ClientModInitializer;
public final class LiveQa implements ClientModInitializer {
 final boolean old=System.getProperty("dot.velo.testGame").contains("/1.21.11/");
 final Path out=Path.of(System.getProperty("dot.velo.testGame"));
 final int port=Integer.getInteger("dot.velo.testPort",0);
 static Class<?> cls(String s)throws Exception{return Class.forName(s);}
 static Object field(Object x,String f)throws Exception{return x.getClass().getField(f).get(x);}
 static Method signature(Class<?> c,String n,int p)throws Exception{
  for(Method x:c.getMethods())if(x.getName().equals(n)&&x.getParameterCount()==p)return x;
  throw new NoSuchMethodException(c.getName()+" "+n);
 }
 @Override public void onInitializeClient(){
  if(port<25570||port>25599)throw new IllegalArgumentException("QA loopback ports only");
  try{
   String base="net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents";
   Class<?> tick=cls(base+"$EndTick");
   Object callback=Proxy.newProxyInstance(tick.getClassLoader(),new Class<?>[]{tick},(p,m,x)->{
    if(m.getName().equals("onEndTick")){ tick(x[0]);return null; }
    if(m.getName().equals("toString"))return "Velo QA test loop";
    if(m.getName().equals("hashCode"))return System.identityHashCode(p);
    if(m.getName().equals("equals"))return p==x[0];
    return null;
   });
   Object event=cls(base).getField("END_CLIENT_TICK").get(null);
   cls("net.fabricmc.fabric.api.event.Event").getMethod("register",Object.class).invoke(event,callback);
  } catch(Exception e){throw new RuntimeException(e);}
 }
 void tick(Object c) {
  try{
   if(field(c,old?"field_1687":"level")==null && Files.deleteIfExists(out.resolve("join-request"))){
    Class<?> connect=cls(old?"net.minecraft.class_412":"net.minecraft.client.gui.screens.ConnectScreen");
    Class<?> title=cls(old?"net.minecraft.class_442":"net.minecraft.client.gui.screens.TitleScreen");
    Class<?> address=cls(old?"net.minecraft.class_639":"net.minecraft.client.multiplayer.resolver.ServerAddress");
    Class<?> server=cls(old?"net.minecraft.class_642":"net.minecraft.client.multiplayer.ServerData");
    Class<?> enumType=cls(old?"net.minecraft.class_642$class_8678":"net.minecraft.client.multiplayer.ServerData$Type");
    Object type=enumType.getField(old?"field_45611":"OTHER").get(null);
    Object target=address.getConstructor(String.class,int.class).newInstance("127.0.0.1",port);
    Object data=server.getConstructor(String.class,String.class,enumType).newInstance("Private Velo QA","127.0.0.1:"+port,type);
    signature(connect,old?"method_36877":"startConnecting",6).invoke(null,title.getConstructor().newInstance(),c,target,data,false,null);
    System.out.println("QA requested normal private loopback join");
   }
   Path mode=out.resolve("cloak-proof-style");
   if(Files.isRegularFile(mode)){
    String value=Files.readString(mode).trim();
    if(value.equals("Classic")||value.equals("Cloth physics")){
     Class.forName("net.veloclient.velo.client.modules.cosmetics.CapeCosmeticsModule")
       .getMethod("setStyleName",String.class).invoke(null,value);
     Files.writeString(out.resolve("cloak-proof-style."+(value.equals("Classic")?"classic":"cloth")),value);
    }
    Files.deleteIfExists(mode);
   }
  }catch(Throwable e){System.err.println("QA event failed "+e);e.printStackTrace();}
 }
}
'''
src=p/'LiveQa.java';src.write_text(source)
classes=p/'qaclasses';classes.mkdir(exist_ok=True)
loader=Path('mclibs/net/fabricmc/fabric-loader/0.19.5/fabric-loader-0.19.5.jar')
subprocess.run([str(Path(__import__('os').environ['JAVA_HOME'])/'bin/java'),'-m','jdk.compiler/com.sun.tools.javac.Main','--release','21','-proc:none','-cp',str(loader),'-d',str(classes),str(src)],check=True)
with zipfile.ZipFile(p/'qa-probe.jar','w') as z:
 for f in classes.rglob('*.class'):z.write(f,str(f.relative_to(classes)))
 z.writestr('fabric.mod.json',json.dumps({'schemaVersion':1,'id':'dot_live_qa','version':'1.0.0','environment':'client','entrypoints':{'client':['qa.dot.LiveQa']},'depends':{'fabricloader':'>=0.19.3','fabric-api':'*'}}))

