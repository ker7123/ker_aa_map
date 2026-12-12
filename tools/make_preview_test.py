import sys
from PIL import Image, ImageDraw, ImageFont
W,H=1920,720
cx,cy,cw,ch=127,17,1145,686            # region.json crop (AA map area of the centre screen)
im=Image.new('RGB',(W,H),(18,22,30)); d=ImageDraw.Draw(im)
F=lambda s: ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',s)
# map area: grid every 40 px, brighter every 200 px, coordinates on the 200 lines
d.rectangle([cx,cy,cx+cw-1,cy+ch-1],fill=(46,62,84))
for x in range(cx,cx+cw,40):
    d.line([x,cy,x,cy+ch-1],fill=(90,110,140) if (x-cx)%200==0 else (60,78,102),width=2 if (x-cx)%200==0 else 1)
    if (x-cx)%200==0 and x>cx: d.text((x+4,cy+ch-26),str(x-cx),fill=(150,170,200),font=F(16))
for y in range(cy,cy+ch,40):
    d.line([cx,y,cx+cw-1,y],fill=(90,110,140) if (y-cy)%200==0 else (60,78,102),width=2 if (y-cy)%200==0 else 1)
    if (y-cy)%200==0 and y>cy: d.text((cx+6,y+4),str(y-cy),fill=(150,170,200),font=F(16))
# Naver sign column (right side of the map, about x 1062-1245 on the centre screen)
d.rectangle([1062,cy+40,1245,cy+ch-40],outline=(255,70,70),width=4)
for i,yy in enumerate((cy+90,cy+250,cy+410)):
    d.ellipse([1104,yy,1204,yy+100],outline=(255,70,70),width=10,fill=(255,255,255))
    d.text((1154,yy+50),('60','80','100')[i],fill=(20,20,20),font=F(34),anchor='mm')
d.text((1154,cy+ch-70),'SIGNS',fill=(255,120,120),font=F(22),anchor='mm')
# own car arrow in the middle of the map
mx,my=cx+cw//2-80,cy+ch//2+60
d.polygon([(mx,my-40),(mx+28,my+30),(mx,my+16),(mx-28,my+30)],fill=(80,200,255))
# centre cross, corner marks, border
X,Y=cx+cw//2,cy+ch//2
d.line([X-60,Y,X+60,Y],fill=(255,255,255),width=3); d.line([X,Y-60,X,Y+60],fill=(255,255,255),width=3)
d.rectangle([cx,cy,cx+cw-1,cy+ch-1],outline=(255,160,0),width=6)
L=70
for (px,py,sx,sy) in ((cx,cy,1,1),(cx+cw-1,cy,-1,1),(cx,cy+ch-1,1,-1),(cx+cw-1,cy+ch-1,-1,-1)):
    d.line([px,py,px+sx*L,py],fill=(255,230,0),width=12); d.line([px,py,px,py+sy*L],fill=(255,230,0),width=12)
d.text((cx+22,cy+18),'TOP LEFT',fill=(255,230,0),font=F(26))
d.text((1040,cy+ch-18),'BOTTOM RIGHT',fill=(255,230,0),font=F(26),anchor='rd')
d.text((X,cy+40),'KER AA MAP  TEST IMAGE',fill=(255,255,255),font=F(34),anchor='mm')
im.save(sys.argv[1])
