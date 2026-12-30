using System;

using Proc=System.Diagnostics.Process;
using System.Runtime.InteropServices;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Input;
using System.Windows.Markup;
using System.Windows.Threading;
using F=System.Windows.Forms;
using D=System.Drawing;
using Microsoft.Win32;
class MonitorWindow:Window {
 const string app="Codex Monitor";
 string root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".codex");
 string exe=System.Reflection.Assembly.GetExecutingAssembly().Location;
 string locked,current;
 bool recent=false;
 const string dbLib="winsqlite3.dll";
 [DllImport(dbLib,CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_open_v2(byte[] file,out IntPtr db,int flags,IntPtr vfs);
 [DllImport(dbLib,CallingConvention=CallingConvention.Cdecl,CharSet=CharSet.Unicode,ExactSpelling=true)] static extern int sqlite3_prepare16_v2(IntPtr db,string sql,int len,out IntPtr stmt,IntPtr tail);
 [DllImport(dbLib,CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_step(IntPtr stmt);
 [DllImport(dbLib,CallingConvention=CallingConvention.Cdecl)] static extern IntPtr sqlite3_column_text16(IntPtr stmt,int col);
 [DllImport(dbLib,CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_finalize(IntPtr stmt);
 [DllImport(dbLib,CallingConvention=CallingConvention.Cdecl)] static extern int sqlite3_close(IntPtr db);
 string ActiveId(){
 IntPtr db=IntPtr.Zero,q=IntPtr.Zero;
 try{
 var file=Encoding.UTF8.GetBytes(Path.Combine(root,".codex-global-state.sqlite")+"\0");
 if(sqlite3_open_v2(file,out db,1,IntPtr.Zero)!=0)return null;
 if(sqlite3_prepare16_v2(db,"SELECT value FROM settings WHERE key='desktop-last-route-v1'",-1,out q,IntPtr.Zero)!=0)return null;
 if(sqlite3_step(q)!=100)return null;
 var data=js.Deserialize<Dictionary<string,object>>(Marshal.PtrToStringUni(sqlite3_column_text16(q,0)));
 if(sqlite3_step(q)!=101)return null;
 var match=Regex.Match((string)data["route"],@"^/local/([0-9a-fA-F-]{36})(?:[/?#]|$)");
 return match.Groups[1].Value;
 }catch{return null;}finally{if(q!=IntPtr.Zero)sqlite3_finalize(q);if(db!=IntPtr.Zero)sqlite3_close(db);}
 }
 string prevId,prevFile;
 FileInfo[] Candidates(string pin,bool latest,FileInfo[] a,out string message){
 message=null;
 if(pin!=null)return new[]{new FileInfo(pin)};
 if(latest)return a;
 string id=ActiveId();
 if(String.IsNullOrEmpty(id)){message=id==null?"无法读取当前会话":"当前页面暂无本地统计";return new FileInfo[0];}
 if(prevId!=id||prevFile==null||!File.Exists(prevFile)){
 prevId=id;
 prevFile=Directory.EnumerateFiles(Path.Combine(root,"sessions"),"*-"+id+".jsonl",SearchOption.AllDirectories).FirstOrDefault();
 }
 if(prevFile==null){message="未找到当前会话记录";return new FileInfo[0];}
 return new[]{new FileInfo(prevFile)};
 }
 Dictionary<string,string> names=new Dictionary<string,string>();
 Dictionary<string,Stat> cache=new Dictionary<string,Stat>();
 FileInfo[] files=new FileInfo[0];
 JavaScriptSerializer js=new JavaScriptSerializer();
 F.NotifyIcon tray=new F.NotifyIcon();
 DispatcherTimer timer=new DispatcherTimer();
 bool mini=false,busy=false;
 int ticks=0;
 const string PositionKey="Software\\CodexMonitor";
 void RestorePosition(){
  try{using(var k=Registry.CurrentUser.OpenSubKey(PositionKey)){
   if(k==null)return;
   double x=Convert.ToDouble(k.GetValue("Left",double.NaN));
   double y=Convert.ToDouble(k.GetValue("Top",double.NaN));
   if(double.IsNaN(x)||double.IsNaN(y))return;
   var a=SystemParameters.WorkArea;
   Left=Math.Max(a.Left,Math.Min(x,a.Right-ActualWidth));
   Top=Math.Max(a.Top,Math.Min(y,a.Bottom-ActualHeight));
  }}catch{}
 }
 void SavePosition(){
  try{using(var k=Registry.CurrentUser.CreateSubKey(PositionKey)){
   k.SetValue("Left",Left);k.SetValue("Top",Top);
  }}catch{}
 }
 class Stat {
 public long offset,used,cap,total,input,output,cached,reason;
 public DateTime at;
 public long drop;
 }
 T Get<T>(string id) where T:FrameworkElement{return (T)((FrameworkElement)Content).FindName(id);}
 void Set(string id,string s){Get<TextBlock>(id).Text=s;}
 static string Id(string path){return Regex.Match(path,@"[a-fA-F0-9-]{36}(?=\.jsonl$)").Value;}
 string NameOf(string path){string id=Id(path),n;return names.TryGetValue(id,out n)?n:Path.GetFileNameWithoutExtension(path);}
 static long N(Dictionary<string,object> d,string k){return d.ContainsKey(k)?Convert.ToInt64(d[k]):0;}
 void Scan(FileInfo f,Stat s){
 using(var fs=new FileStream(f.FullName,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete)){
 if(fs.Length<s.offset){s.offset=0;s.cap=0;s.at=DateTime.MinValue;}
 if(fs.Length==s.offset)return;
 fs.Position=s.offset;
 byte[] buf=new byte[65536];
 int count;long pos=s.offset;
 using(var line=new MemoryStream()){
 while((count=fs.Read(buf,0,buf.Length))>0){
 int start=0;
 for(int j=0;j<count;j++){
 if(buf[j]!=10)continue;
 line.Write(buf,start,j-start);
 string raw=Encoding.UTF8.GetString(line.GetBuffer(),0,(int)line.Length);
 line.SetLength(0);start=j+1;s.offset=pos+j+1;
 if(!raw.Contains("\"token_count\""))continue;
 try{
 var r=js.Deserialize<Dictionary<string,object>>(raw);
 if((string)r["type"]!="event_msg")continue;
 var p=(Dictionary<string,object>)r["payload"];
 if((string)p["type"]!="token_count")continue;
 var info=(Dictionary<string,object>)p["info"];
 var last=(Dictionary<string,object>)info["last_token_usage"];
 var total=(Dictionary<string,object>)info["total_token_usage"];
 long cap=N(info,"model_context_window"),used=N(last,"total_tokens");
 if(cap<=0||used<=0)continue;
 var at=DateTimeOffset.Parse((string)r["timestamp"]).LocalDateTime;
 if(s.cap==cap&&s.used-used>cap/5)s.drop=s.used-used;
 s.at=at;s.used=used;s.cap=cap;s.total=N(total,"total_tokens");s.input=N(total,"input_tokens");s.output=N(total,"output_tokens");s.cached=N(total,"cached_input_tokens");s.reason=N(total,"reasoning_output_tokens");
 }catch(Exception){}
 }
 line.Write(buf,start,count-start);pos+=count;
 }
 }
 }}
 void RefreshData(){
 if(busy)return;busy=true;
 string pin=locked;bool latest=recent;
 bool list=ticks++%5==0;
 System.Threading.Tasks.Task.Run(delegate{
 try{
 var a=list?new DirectoryInfo(Path.Combine(root,"sessions")).EnumerateFiles("rollout-*.jsonl",SearchOption.AllDirectories).OrderByDescending(x=>x.LastWriteTimeUtc).Take(40).ToArray():files;
 Dictionary<string,string> labels=null;
 if(list){
 labels=new Dictionary<string,string>();
 try{using(var stream=new FileStream(Path.Combine(root,"session_index.jsonl"),FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete))
 using(var read=new StreamReader(stream)){
 string l;while((l=read.ReadLine())!=null)try{var d=js.Deserialize<Dictionary<string,object>>(l);labels[(string)d["id"]]=(string)d["thread_name"];}catch{}
 }}catch{}
 }
 Stat best=null;string path=null;
 string message;var candidates=Candidates(pin,latest,a,out message);
 foreach(var f in candidates){
 try{
 f.Refresh();if(!f.Exists)continue;
 if(best!=null && f.LastWriteTime<best.at.AddSeconds(-2))continue;
 Stat s;if(!cache.TryGetValue(f.FullName,out s)){s=new Stat();cache[f.FullName]=s;}
 Scan(f,s);
 if(s.cap>0&&(best==null||s.at>best.at)){best=s;path=f.FullName;}
 }catch(IOException){}catch(UnauthorizedAccessException){}
 }
 Dispatcher.Invoke(new Action(delegate{
 files=a;if(labels!=null)names=labels;
 if(pin==locked&&latest==recent){current=path;Display(best);if(best==null){tray.Text=app;if(message!=null)Set("title",message);else if(candidates.Length==1)Set("title",NameOf(candidates[0].FullName));}}
 }));
 }catch(Exception){Dispatcher.Invoke(new Action(delegate{Set("status","无法读取本机会话");}));}
 finally{Dispatcher.BeginInvoke(new Action(delegate{busy=false;}));}
 });
 }

 void Display(Stat s){
 if(s==null){Set("status","等待有效统计");Set("title",locked==null?"等待会话":NameOf(locked));foreach(string k in new[]{"percent","fraction","left","total","input","output","hit","time"})Set(k,"—");Get<Border>("fill").Width=0;return;}
 double ratio=(double)s.used/s.cap;
 var color=(Brush)new BrushConverter().ConvertFromString(ratio>=.9?"#FF817D":ratio>=.8?"#FFBF67":"#64E3C2");
 Get<Border>("fill").Background=color;Get<Border>("fill").Width=278*Math.Min(1,ratio);
 Get<TextBlock>("percent").Foreground=color;
 Set("percent",ratio.ToString("0.0%"));
 Set("fraction",s.used.ToString("N0")+" / "+s.cap.ToString("N0"));
 Set("left","剩余 "+Math.Max(0,s.cap-s.used).ToString("N0"));
 Set("title",NameOf(current));Get<TextBlock>("title").ToolTip=NameOf(current)+"\n"+Id(current);
 Set("total",s.total.ToString("N0"));Set("input",s.input.ToString("N0"));Set("output",s.output.ToString("N0"));
 Set("hit",s.input>0?((double)s.cached/s.input).ToString("0.00%"):"—");
 Get<TextBlock>("hit").ToolTip="缓存输入 "+s.cached.ToString("N0");
 Get<TextBlock>("output").ToolTip="其中推理 "+s.reason.ToString("N0");
 Set("status",(locked!=null?"已锁定会话":recent?"最近活跃":"跟随当前会话")+(s.drop>0?" · 占用曾回落":""));
 Set("time",s.at.ToString(s.at.Date==DateTime.Today?"HH:mm:ss":"MM-dd HH:mm"));
 Get<TextBlock>("time").ToolTip="最近一次用量记录 · 本地时间";
 tray.Text=app+"  "+ratio.ToString("0.0%")+"  "+s.used.ToString("N0")+" / "+s.cap.ToString("N0");
 }
 void Toggle(){mini=!mini;Get<StackPanel>("detail").Visibility=mini?Visibility.Collapsed:Visibility.Visible;Get<StackPanel>("summary").Visibility=mini?Visibility.Collapsed:Visibility.Visible;}
 MenuItem Add(ItemsControl parent,string title,Action run,bool check=false){
 var item=new MenuItem{Header=title,IsChecked=check};
 item.Click+=delegate{run();};parent.Items.Add(item);return item;}
 const string runKey=@"Software\Microsoft\Windows\CurrentVersion\Run";
 void Menu(){
 var m=new ContextMenu();
 Add(m,mini?"展开详情":"精简模式",Toggle);
 Add(m,"保持置顶",()=>Topmost=!Topmost,Topmost);
 var o=new MenuItem{Header="不透明度"};m.Items.Add(o);
 foreach(int k in new[]{100,90,80,70,60}){int v=k;Add(o,v+"%",()=>Opacity=v/100.0,Math.Abs(Opacity-v/100.0)<.01);}
 m.Items.Add(new Separator());
 Add(m,"跟随当前打开的会话",()=>{recent=false;locked=null;ticks=0;RefreshData();},locked==null&&!recent);
 Add(m,"跟随最近活跃的会话",()=>{recent=true;locked=null;ticks=0;RefreshData();},locked==null&&recent);
 if(current!=null)Add(m,"锁定当前会话",()=>{locked=current;RefreshData();},locked!=null&&current==locked);
 var list=new MenuItem{Header="选择最近会话"};m.Items.Add(list);
 foreach(var f in files.Take(15)){string path=f.FullName;string n=NameOf(path);if(n.Length>37)n=n.Substring(0,37)+"…";Add(list,f.LastWriteTime.ToString("MM-dd HH:mm  ")+n.Replace("_","__"),()=>{locked=path;RefreshData();},locked==path);}
 m.Items.Add(new Separator());
 bool auto=false;using(var key=Registry.CurrentUser.OpenSubKey(runKey)){auto=key!=null&&key.GetValue(app)!=null;}
 Add(m,"登录时启动",()=>{try{using(var key=Registry.CurrentUser.CreateSubKey(runKey)){if(auto)key.DeleteValue(app,false);else key.SetValue(app,"\""+exe+"\"");}}catch(Exception e){MessageBox.Show(e.Message);}},auto);
 Add(m,"隐藏到托盘",Hide);Add(m,"退出",Close);
 m.Placement=System.Windows.Controls.Primitives.PlacementMode.MousePoint;m.IsOpen=true;
 }
 class Bridge:IDisposable{
  readonly JavaScriptSerializer serializer=new JavaScriptSerializer();
  readonly System.IO.Pipes.NamedPipeClientStream pipe;
  readonly StreamReader input;
  readonly StreamWriter output;
  readonly string token;
  public Bridge(){
   string file=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"CodexMonitor","endpoint.json");
   var config=serializer.Deserialize<Dictionary<string,object>>(File.ReadAllText(file));
   string name=(string)config["name"];
   if(!Regex.IsMatch(name,@"^codex-context-compact-[a-f0-9-]{36}$"))throw new IOException();
   token=(string)config["token"];
   pipe=new System.IO.Pipes.NamedPipeClientStream(".",name,System.IO.Pipes.PipeDirection.InOut,System.IO.Pipes.PipeOptions.Asynchronous,System.Security.Principal.TokenImpersonationLevel.Identification);
   try{
    pipe.Connect(1500);
    input=new StreamReader(pipe,new UTF8Encoding(false));
    output=new StreamWriter(pipe,new UTF8Encoding(false)){AutoFlush=true,NewLine="\n"};
    var info=Call("bridge/info",new{});
    if(!(bool)info["ready"]||!Equals(info["bridgePid"],config["pid"]))throw new IOException();
   }catch{pipe.Dispose();throw;}
  }
  public void Dispose(){pipe.Dispose();}
  int seq;
  public Dictionary<string,object> Call(string method,object args){
   output.WriteLine(serializer.Serialize(new{id=++seq,token=token,method=method,@params=args}));
   var task=input.ReadLineAsync();
   if(!task.Wait(16000))throw new TimeoutException();
   if(task.Result==null)throw new IOException();
   var data=serializer.Deserialize<Dictionary<string,object>>(task.Result);
   if(Convert.ToInt32(data["id"])!=seq)throw new IOException();
   if(data.ContainsKey("error")){
    string message=(string)((Dictionary<string,object>)data["error"])["message"];
    throw new InvalidOperationException(message.Contains("not loaded")?"请在桌面端重新打开此会话":"桥接请求失败 "+Regex.Match(message,@"-\d{4,6}").Value);
   }
   return (Dictionary<string,object>)data["result"];
  }
 }
 string RequestCompact(string path,Button button){
  string id=path==null?null:Id(path);
  if(string.IsNullOrEmpty(id)||ActiveId()!=id)return "请切到悬浮窗显示的会话";
  bool sent=false;
  try{
   using(var client=new Bridge()){
    var target=new{threadId=id};
    var before=client.Call("compaction/status",target);
    if((string)before["runtimeStatus"]!="idle")return "请等本轮回复结束后再压缩";
    if(ActiveId()!=id)return "已切换会话，操作取消";
    sent=true;
    var job=client.Call("compaction/request",new{threadId=id,reason="Manual compact from Codex Monitor"});
    if((string)job["state"]=="cooldown")return "冷却中，剩余 "+Math.Ceiling(Convert.ToDouble(job["retryAfterMs"])/1000)+" 秒";
    client.Call("compaction/arm",target);
    for(int i=0;i<360;i++){
     string state=(string)job["state"];
     if(state=="completed")return "当前请求已压缩完成";
     if(state=="cancelled")return "会话状态改变，已取消";
     if(state!="queued"&&state!="submitting"&&state!="submitted")return "压缩未确认 · "+state;
     string label=state=="queued"?"等待会话空闲…":"正在压缩，请勿发送消息…";
     Dispatcher.Invoke(new Action(()=>button.Content=label));
     System.Threading.Thread.Sleep(1800);
     var next=client.Call("compaction/status",target)["job"] as Dictionary<string,object>;
     if(next==null||!Equals(next["requestId"],job["requestId"]))return "状态已变化，请检查会话";
     job=next;
    }
    return "未收到完成通知，请检查会话";
   }
  }catch(InvalidOperationException ex){return ex.Message;}
   catch{return sent?"连接中断，请核查压缩结果":"请用桌面桥接快捷方式启动";}
 }

 bool compactBusy;
 async void CompactClick(object sender,RoutedEventArgs e){
  if(compactBusy)return;
  compactBusy=true;
  var b=Get<Button>("compact");b.IsEnabled=false;b.Content="正在检查当前会话…";
  var path=current;
  try{b.Content=await System.Threading.Tasks.Task.Run(()=>RequestCompact(path,b));}
  catch{b.Content="无法访问本地会话或后台";}
  await System.Threading.Tasks.Task.Delay(6500);
  b.Content="手动压缩当前会话";b.IsEnabled=true;compactBusy=false;
 }
 async void ProbeBridge(){
  if(probing||compactBusy)return;
  probing=true;
  try{
   bool ok=await System.Threading.Tasks.Task.Run(()=>{try{using(var c=new Bridge()){return true;}}catch{return false;}});
   if(!compactBusy)Get<Button>("compact").Content=ok?"手动压缩当前会话 · 已连接":"桥接未连接 · 请从桥接版启动";
  }finally{probing=false;}
 }
 bool probing;
 int pollCount;
 public MonitorWindow(){
 Title=app;WindowStyle=WindowStyle.None;AllowsTransparency=true;Background=Brushes.Transparent;ResizeMode=ResizeMode.NoResize;Topmost=true;SizeToContent=SizeToContent.WidthAndHeight;ShowInTaskbar=false;
 Content=XamlReader.Parse(@"<Border xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml' Background='#FC131B29' BorderBrush='#364255' BorderThickness='1' CornerRadius='18' Padding='18,13' Width='316'>
 <Border.Resources>
 <Style TargetType='TextBlock'><Setter Property='FontFamily' Value='Segoe UI, Microsoft YaHei UI'/><Setter Property='Foreground' Value='#ABBACF'/><Setter Property='FontSize' Value='13'/><Setter Property='VerticalAlignment' Value='Center'/></Style>
 <Style x:Key='num' TargetType='TextBlock' BasedOn='{StaticResource {x:Type TextBlock}}'><Setter Property='Foreground' Value='#F2F6FF'/><Setter Property='HorizontalAlignment' Value='Right'/><Setter Property='FontSize' Value='14'/><Setter Property='FontWeight' Value='SemiBold'/></Style>
 </Border.Resources>
 <StackPanel>
 <Grid><StackPanel Orientation='Horizontal'><Image x:Name='brand' Width='22' Height='22' Margin='0,0,7,0'/><TextBlock Text='Codex Monitor' FontWeight='SemiBold' FontSize='15' Foreground='White'/></StackPanel>
 <StackPanel Orientation='Horizontal' HorizontalAlignment='Right'><TextBlock x:Name='more' Cursor='Hand' Padding='8,4' Text='•••' ToolTip='设置与会话'/><TextBlock x:Name='hide' Padding='8,4' Cursor='Hand' Text='—' ToolTip='隐藏到托盘'/><TextBlock x:Name='exit' Padding='8,0,0,0' Cursor='Hand' Text='×' FontSize='20' ToolTip='退出'/></StackPanel></Grid>
 <StackPanel x:Name='summary'><TextBlock x:Name='title' TextTrimming='CharacterEllipsis' Margin='0,6,0,5' Text='正在读取本机会话…'/></StackPanel>
 <Grid ToolTip='估算占用 = 最近一次请求总 Token ÷ 模型上下文窗口。双击切换精简模式。'><TextBlock Text='上下文 · 估算'/><TextBlock x:Name='percent' Style='{StaticResource num}' FontSize='26' Text='—'/></Grid>
 <Border Background='#303D50' Height='7' Margin='0,6,0,3' CornerRadius='4'><Border x:Name='fill' Width='0' HorizontalAlignment='Left' CornerRadius='4'/></Border>
 <StackPanel x:Name='detail'>
 <Button x:Name='compact' Content='手动压缩当前会话' Cursor='Hand' Margin='0,8,0,4' Height='32' FontSize='13' Background='#21483F' Foreground='#91F6D6' ToolTip='使用桌面端当前连接压缩会话。请等待回复结束，压缩期间请勿发消息。'>
 <Button.Template><ControlTemplate TargetType='Button'><Border x:Name='box' CornerRadius='8' Background='{TemplateBinding Background}'><ContentPresenter HorizontalAlignment='Center' VerticalAlignment='Center'/></Border><ControlTemplate.Triggers><Trigger Property='IsMouseOver' Value='True'><Setter TargetName='box' Property='Background' Value='#296454'/></Trigger></ControlTemplate.Triggers></ControlTemplate></Button.Template>
 </Button>
 <Grid Margin='0,5,0,13'><TextBlock x:Name='fraction' FontSize='12'/><TextBlock x:Name='left' FontSize='12' HorizontalAlignment='Right'/></Grid>
 <Border Height='1' Background='#2B394D'/>
 <Grid Margin='0,7,0,0'><TextBlock Text='会话累计 Token'/><TextBlock x:Name='total' Style='{StaticResource num}'/></Grid>
<Grid Margin='0,7,0,0'><TextBlock Text='累计输入'/><TextBlock x:Name='input' Style='{StaticResource num}'/></Grid>
<Grid Margin='0,7,0,0'><TextBlock Text='累计输出'/><TextBlock x:Name='output' Style='{StaticResource num}'/></Grid>
<Grid Margin='0,7,0,0'><TextBlock Text='缓存输入占比'/><TextBlock x:Name='hit' Style='{StaticResource num}'/></Grid>
<Grid Margin='0,13,0,0'><TextBlock x:Name='status' Foreground='#64E3C2' FontSize='12' Text='读取中'/><TextBlock x:Name='time' HorizontalAlignment='Right' FontSize='12'/></Grid>
</StackPanel></StackPanel></Border>");
 Get<Button>("compact").Click+=CompactClick;
 Get<TextBlock>("more").MouseLeftButtonDown+=(s,e)=>{e.Handled=true;Menu();};
 Get<TextBlock>("hide").MouseLeftButtonDown+=(s,e)=>{e.Handled=true;Hide();};
 Get<TextBlock>("exit").MouseLeftButtonDown+=(s,e)=>{e.Handled=true;Close();};
 MouseLeftButtonDown+=(s,e)=>{if(e.ClickCount==2)Toggle();else if(e.LeftButton==MouseButtonState.Pressed)DragMove();};
 MouseRightButtonUp+=delegate{Menu();};
 var area=SystemParameters.WorkArea;Left=area.Right-342;Top=area.Top+55;
 Loaded+=delegate{RestorePosition();};
 using(var stream=typeof(MonitorWindow).Assembly.GetManifestResourceStream("Monitor.ico")){using(var icon=new D.Icon(stream,32,32)){tray.Icon=(D.Icon)icon.Clone();Icon=System.Windows.Interop.Imaging.CreateBitmapSourceFromHIcon(icon.Handle,Int32Rect.Empty,System.Windows.Media.Imaging.BitmapSizeOptions.FromEmptyOptions());Get<Image>("brand").Source=Icon;}}tray.Text=app;tray.Visible=true;
 tray.MouseClick+=(s,e)=>{Show();Activate();if(e.Button==F.MouseButtons.Right)Menu();};
 Closed+=delegate{SavePosition();timer.Stop();tray.Dispose();};
 timer.Interval=TimeSpan.FromSeconds(1);timer.Tick+=delegate{RefreshData();if(pollCount++%10==0)ProbeBridge();};timer.Start();RefreshData();
 }
 [STAThread] public static void Main(){
 bool first;
 using(var mutex=new System.Threading.Mutex(true,@"Local\CodexMonitor_8e16",out first)){
 if(!first){new System.Threading.EventWaitHandle(false,System.Threading.EventResetMode.AutoReset,@"Local\CodexMonitor_show8e16").Set();return;}
 var appObj=new Application();
 var w=new MonitorWindow();
 var signal=new System.Threading.EventWaitHandle(false,System.Threading.EventResetMode.AutoReset,@"Local\CodexMonitor_show8e16");
 System.Threading.ThreadPool.RegisterWaitForSingleObject(signal,(state,timeout)=>w.Dispatcher.BeginInvoke(new Action(()=>{w.Show();w.Activate();})),null,-1,false);
 appObj.Run(w);
 }
 }
}

