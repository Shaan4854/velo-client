import ctypes as C, re, subprocess,time
s=subprocess.check_output(['xwininfo','-root','-tree'],text=True)
m=[]
for ln in s.splitlines():
 if 'Minecraft' in ln or 'Velo Client' in ln:
  j=re.match(r'\s*(0x[\da-fA-F]+).*?(\d+)x(\d+)\+',ln)
  if j and int(j[2])*int(j[3])>300000:m.append((int(j[2])*int(j[3]),int(j[1],16)))
if not m:raise RuntimeError(s[-1500:])
_,wid=max(m)
x=C.CDLL('libX11.so.6');t=C.CDLL('libXtst.so.6')
x.XOpenDisplay.argtypes=[C.c_char_p];x.XOpenDisplay.restype=C.c_void_p
d=x.XOpenDisplay(None)
if not d:raise RuntimeError('display unavailable')
x.XRaiseWindow.argtypes=[C.c_void_p,C.c_ulong];x.XSetInputFocus.argtypes=[C.c_void_p,C.c_ulong,C.c_int,C.c_ulong]
x.XKeysymToKeycode.argtypes=[C.c_void_p,C.c_ulong];x.XKeysymToKeycode.restype=C.c_ubyte
x.XFlush.argtypes=[C.c_void_p];x.XCloseDisplay.argtypes=[C.c_void_p]
t.XTestFakeKeyEvent.argtypes=[C.c_void_p,C.c_uint,C.c_int,C.c_ulong]
x.XRaiseWindow(d,wid);x.XSetInputFocus(d,wid,1,0);x.XFlush(d);time.sleep(.22)
code=x.XKeysymToKeycode(d,0xffbf)
if not code:raise RuntimeError('F2 unmapped')
t.XTestFakeKeyEvent(d,code,1,0);x.XFlush(d);time.sleep(.1)
t.XTestFakeKeyEvent(d,code,0,0);x.XFlush(d);x.XCloseDisplay(d)

