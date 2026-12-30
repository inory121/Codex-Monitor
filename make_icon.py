from PIL import Image,ImageDraw
from math import sin,cos,radians
from io import BytesIO
import struct
def icon(n):
 s=8 if n>=128 else 16
 w=n*s
 a=Image.new("RGBA",(w,w))
 d=ImageDraw.Draw(a)
 def u(x):return round(x*w/256)
 def box(*xs):return tuple(map(u,xs))
 def dot(x,y,r,c):d.ellipse(box(x-r,y-r,x+r,y+r),fill=c)
 d.rounded_rectangle(box(4,4,252,252),u(58),fill='#101A2B',outline='#384962',width=u(3))
 r=83
 t=30 if n<=24 else 25
 for j in range(271):
  angle=radians(45+j)
  k=j/270
  c=tuple(round(x*(1-k)+y*k) for x,y in zip((68,159,255),(93,255,199)))
  dot(128+r*cos(angle),128+r*sin(angle),t/2,c)
 for j,h in enumerate([29,55,85]):
  x=101+j*30
  b=19 if n<=24 else 17
  d.rounded_rectangle(box(x-b/2,165-h,x+b/2,165),u(b/2),fill=['#ECF6FF','#ECF6FF','#70F4CE'][j])
 dot(207,128,14 if n>24 else 16,'#65FBD1')
 return a.resize((n,n),Image.Resampling.LANCZOS)
sizes=[16,20,24,32,40,48,64,96,128,256]
data=[]
for n in sizes:
 f=BytesIO();icon(n).save(f,'PNG');data.append(f.getvalue())
with open('outputs/CodexMonitor.ico','wb') as f:
 f.write(struct.pack('<HHH',0,1,len(data)))
 off=6+len(data)*16
 for n,b in zip(sizes,data):
  f.write(struct.pack('<BBBBHHII',n%256,n%256,0,0,1,32,len(b),off));off+=len(b)
 for b in data:f.write(b)
icon(256).save('outputs/CodexMonitor.png')
