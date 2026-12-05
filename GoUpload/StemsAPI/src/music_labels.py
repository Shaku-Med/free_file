"""The subgenres CLAP can name, and the sentences it compares the audio
against to decide. A genre is scored by how close the audio sits to its
sentences, so each one names the genre and also describes how it sounds: CLAP
knows the sound of a log drum better than the word amapiano.

AST (audioset.py) picks the family first; CLAP only chooses among the genres
of that family. Adding a genre is one line here. Keep names lowercase, at most
40 characters, and give every genre a family from FAMILIES, which must match
audioset.FAMILY_LABELS.
"""

from __future__ import annotations

FAMILIES = (
    "hip hop", "r&b and soul", "pop", "african", "latin", "caribbean",
    "electronic", "rock", "metal", "jazz", "blues", "country and folk",
    "classical", "gospel and worship", "asian", "middle eastern", "world",
    "soundtrack",
)

# (name, family, sentences)
GENRES: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    # hip hop
    ("hip hop", "hip hop", ("hip hop music with a rapper over a drum beat", "a rap song with bars over a sampled beat")),
    ("boom bap", "hip hop", ("boom bap hip hop with dusty sampled drums and a rapper", "90s style rap with hard kick and snare loops")),
    ("trap", "hip hop", ("trap music with 808 bass, rolling hi hats and a rapper", "a trap rap song with booming 808s and fast hi hat rolls")),
    ("drill", "hip hop", ("drill rap with sliding 808 bass and dark choppy hi hats", "uk drill or brooklyn drill with gliding bass and menacing rap")),
    ("rage", "hip hop", ("rage rap with loud distorted synth leads and heavy 808s", "hyper energetic rage trap with buzzing synths")),
    ("plugg", "hip hop", ("plugg rap with dreamy bell melodies and soft 808s", "pluggnb with airy synth chords and melodic rap")),
    ("phonk", "hip hop", ("phonk with cowbell melodies, memphis rap vocals and distorted 808", "drift phonk with aggressive cowbells and heavy bass")),
    ("cloud rap", "hip hop", ("cloud rap with hazy ambient beats and mumbled vocals", "dreamy reverb heavy rap music")),
    ("grime", "hip hop", ("grime with fast mc vocals over 140 bpm square wave synths", "uk grime with rapid rapping and gritty electronic beats")),
    ("emo rap", "hip hop", ("emo rap with sad guitar loops and melodic vocals", "melancholic rap with emotional sung hooks")),
    ("g funk", "hip hop", ("g funk west coast rap with whiny synth leads and funky bass", "laid back west coast hip hop")),
    ("lofi hip hop", "hip hop", ("lofi hip hop beat with mellow jazzy chords and vinyl crackle", "chill lofi beats to study to")),
    ("afro trap", "hip hop", ("afro trap with african rhythms and french rap", "rap over afrobeat style percussion and 808s")),
    ("jersey club", "hip hop", ("jersey club with bouncy kick patterns and vocal chops", "fast club music with triplet kicks and bed squeak samples")),
    # r&b and soul
    ("r&b", "r&b and soul", ("contemporary r&b with smooth vocals and soft drums", "a slow r&b song with silky singing")),
    ("alternative r&b", "r&b and soul", ("alternative r&b with moody atmospheric production", "dark minimal r&b with airy falsetto vocals")),
    ("neo soul", "r&b and soul", ("neo soul with warm rhodes keys and live bass", "soulful laid back neo soul groove")),
    ("soul", "r&b and soul", ("classic soul music with horns and powerful vocals", "60s soul song with a gospel feel")),
    ("funk", "r&b and soul", ("funk with slap bass, tight drums and rhythm guitar", "groovy funk band with horn stabs")),
    ("disco", "r&b and soul", ("disco with four on the floor drums, strings and funky bass", "70s disco dance music")),
    # pop
    ("pop", "pop", ("a catchy pop song with a big chorus", "mainstream pop music with polished vocals")),
    ("dance pop", "pop", ("dance pop with an upbeat four on the floor beat", "club ready pop song with synths")),
    ("synth pop", "pop", ("synth pop with 80s synthesizers and drum machines", "retro synthwave pop song")),
    ("indie pop", "pop", ("indie pop with jangly guitars and soft vocals", "dreamy indie pop song")),
    ("bedroom pop", "pop", ("lo fi bedroom pop with soft vocals and simple guitar", "intimate home recorded pop")),
    ("hyperpop", "pop", ("hyperpop with pitched up vocals and glitchy maximal synths", "chaotic distorted bubblegum electronic pop")),
    ("pop ballad", "pop", ("an emotional pop ballad with piano and strings", "slow heartfelt love song")),
    ("pop rock", "pop", ("pop rock with guitars and a catchy singalong chorus", "radio friendly rock song")),
    ("sped up", "pop", ("sped up remix with pitched up vocals and fast tempo", "nightcore style sped up song")),
    # african
    ("amapiano", "african", ("amapiano with log drum bass, shakers and jazzy piano chords", "south african amapiano groove with deep log drums")),
    ("afrobeats", "african", ("afrobeats with bouncy african percussion and melodic vocals", "nigerian afrobeats dance song")),
    ("afrobeat", "african", ("afrobeat with funky horns, polyrhythmic drums and long grooves", "fela kuti style afrobeat band")),
    ("afro house", "african", ("afro house with tribal percussion and deep four on the floor kicks", "south african deep afro house with chants")),
    ("afroswing", "african", ("afroswing mixing afrobeats rhythm with uk rap", "uk afro bashment with melodic rap")),
    ("afro fusion", "african", ("afro fusion mixing afrobeats with r&b and dancehall", "laid back afro pop with soulful vocals")),
    ("street pop", "african", ("nigerian street pop with energetic chants and log drum or percussion", "naija street hop party music")),
    ("gqom", "african", ("gqom with dark broken kicks and heavy bass from durban", "raw minimal south african gqom")),
    ("kwaito", "african", ("kwaito with slow house beats and chanted vocals", "90s south african kwaito")),
    ("3 step", "african", ("south african 3 step with rolling triplet drums and deep house chords", "3 step afro house groove")),
    ("highlife", "african", ("highlife with bright guitar melodies and horns", "ghanaian highlife music")),
    ("hiplife", "african", ("hiplife ghanaian rap over highlife rhythms", "ghana hiplife song")),
    ("bongo flava", "african", ("bongo flava with swahili vocals and african pop beats", "tanzanian bongo flava")),
    ("gengetone", "african", ("gengetone kenyan rap over dancehall beats with group chants", "kenyan street music")),
    ("soukous", "african", ("soukous with fast intricate guitar lines and dance rhythms", "congolese rumba and ndombolo")),
    ("coupe decale", "african", ("coupe decale with fast percussive dance beats from ivory coast", "ivorian party music")),
    ("makossa", "african", ("makossa with funky bass and cameroonian dance rhythms", "cameroon makossa")),
    ("kizomba", "african", ("kizomba with slow sensual beats and portuguese vocals", "angolan kizomba")),
    ("kuduro", "african", ("kuduro with fast hard electronic beats from angola", "energetic angolan kuduro")),
    ("mbalax", "african", ("mbalax with sabar drums and senegalese vocals", "senegalese mbalax")),
    ("fuji", "african", ("fuji music with yoruba percussion and call and response vocals", "nigerian fuji and juju")),
    ("afro gospel", "african", ("african gospel praise music with joyful choir and percussion", "afro gospel worship song")),
    ("desert blues", "african", ("desert blues with hypnotic electric guitars from the sahara", "tuareg guitar music")),
    # latin
    ("reggaeton", "latin", ("reggaeton with dembow rhythm and spanish vocals", "latin urban reggaeton party song")),
    ("latin trap", "latin", ("latin trap with spanish rap over 808s and hi hats", "trap en espanol")),
    ("dembow", "latin", ("dominican dembow with fast repetitive drums and chanted vocals", "fast dembow party music")),
    ("bachata", "latin", ("bachata with romantic requinto guitar and bongos", "dominican bachata love song")),
    ("salsa", "latin", ("salsa with piano montunos, brass and congas", "cuban style salsa dance band")),
    ("merengue", "latin", ("merengue with fast tambora drums and accordion", "dominican merengue")),
    ("cumbia", "latin", ("cumbia with a shuffling rhythm and accordion or synth", "latin american cumbia")),
    ("corridos tumbados", "latin", ("corridos tumbados with acoustic guitars, tuba and spanish vocals", "regional mexican music with requinto guitar")),
    ("banda", "latin", ("banda mexican brass band with tuba and clarinets", "regional mexican banda")),
    ("latin pop", "latin", ("latin pop song with spanish vocals", "romantic spanish language pop")),
    ("bossa nova", "latin", ("bossa nova with soft nylon guitar and gentle vocals", "brazilian bossa nova")),
    ("samba", "latin", ("samba with brazilian percussion and cavaquinho", "carnival samba")),
    ("baile funk", "latin", ("brazilian baile funk with tamborzao beats and chants", "funk carioca")),
    ("brazilian phonk", "latin", ("brazilian phonk with distorted funk beats and cowbells", "funk automotivo with heavy bass")),
    ("sertanejo", "latin", ("sertanejo brazilian country music with duet vocals", "brazilian sertanejo")),
    ("tango", "latin", ("tango with bandoneon, violin and dramatic rhythm", "argentine tango")),
    ("guaracha", "latin", ("guaracha aleteo with fast tribal electronic beats", "colombian guaracha")),
    # caribbean
    ("dancehall", "caribbean", ("dancehall with jamaican patois vocals over digital riddims", "jamaican dancehall")),
    ("reggae", "caribbean", ("reggae with offbeat guitar skanks and deep bass", "roots reggae song")),
    ("dub", "caribbean", ("dub reggae with echo, reverb and heavy bass", "instrumental dub")),
    ("soca", "caribbean", ("soca carnival music with fast energetic rhythm", "trinidad soca")),
    ("calypso", "caribbean", ("calypso with steel pans and playful vocals", "caribbean calypso")),
    ("zouk", "caribbean", ("zouk with smooth caribbean rhythms and french creole vocals", "antillean zouk")),
    ("kompa", "caribbean", ("kompa haitian dance music with guitar and steady groove", "haitian konpa")),
    # electronic
    ("house", "electronic", ("house music with four on the floor kick and piano stabs", "classic club house track")),
    ("deep house", "electronic", ("deep house with warm bass and soft chords", "smooth deep house groove")),
    ("tech house", "electronic", ("tech house with punchy drums and groovy bassline", "minimal tech house club track")),
    ("techno", "electronic", ("techno with driving kick drums and hypnotic synths", "dark warehouse techno")),
    ("hard techno", "electronic", ("hard techno with distorted pounding kicks at high tempo", "industrial rave techno")),
    ("melodic techno", "electronic", ("melodic techno with emotional arpeggios and deep kicks", "progressive melodic techno")),
    ("trance", "electronic", ("trance with euphoric supersaw leads and big buildups", "uplifting trance")),
    ("drum and bass", "electronic", ("drum and bass with fast breakbeats and heavy bass", "liquid or jump up dnb")),
    ("jungle", "electronic", ("jungle with chopped amen breaks and reggae bass", "90s jungle")),
    ("dubstep", "electronic", ("dubstep with wobble bass drops and half time drums", "heavy bass music drop")),
    ("uk garage", "electronic", ("uk garage with 2 step swung drums and chopped vocals", "speed garage")),
    ("edm", "electronic", ("edm festival anthem with big drops", "big room electronic dance music")),
    ("future bass", "electronic", ("future bass with lush detuned chords and vocal chops", "melodic future bass")),
    ("hardstyle", "electronic", ("hardstyle with distorted reverse bass kicks", "euphoric hardstyle")),
    ("synthwave", "electronic", ("synthwave with retro 80s synths and gated drums", "outrun retrowave")),
    ("ambient", "electronic", ("ambient music with slow evolving pads and no drums", "calm atmospheric soundscape")),
    ("trip hop", "electronic", ("trip hop with slow breakbeats and moody atmosphere", "downtempo trip hop")),
    ("downtempo", "electronic", ("downtempo chill electronic music", "relaxed chillout beats")),
    ("electro", "electronic", ("electro with robotic synths and drum machine", "electro funk")),
    ("breakbeat", "electronic", ("breakbeat with chopped drum breaks and bass", "big beat breaks")),
    ("footwork", "electronic", ("footwork juke with fast 160 bpm chopped samples", "chicago footwork")),
    ("chiptune", "electronic", ("chiptune with 8 bit video game sounds", "retro game console music")),
    # rock
    ("rock", "rock", ("rock music with electric guitars, bass and drums", "a rock band song")),
    ("classic rock", "rock", ("classic rock with guitar riffs from the 70s", "vintage arena rock")),
    ("hard rock", "rock", ("hard rock with heavy distorted guitar riffs", "loud hard rock")),
    ("alternative rock", "rock", ("alternative rock with distorted guitars", "90s alternative rock")),
    ("indie rock", "rock", ("indie rock with jangly guitars", "garage indie rock band")),
    ("punk", "rock", ("punk rock with fast loud guitars and shouted vocals", "raw punk")),
    ("pop punk", "rock", ("pop punk with fast power chords and catchy whiny vocals", "2000s pop punk")),
    ("emo", "rock", ("emo with emotional vocals and twinkly guitars", "midwest emo")),
    ("grunge", "rock", ("grunge with sludgy distorted guitars", "seattle grunge")),
    ("shoegaze", "rock", ("shoegaze with walls of reverb drenched guitars", "dreamy noisy shoegaze")),
    ("post punk", "rock", ("post punk with dark driving bass and angular guitars", "gloomy post punk")),
    ("psychedelic rock", "rock", ("psychedelic rock with swirling effects and fuzz guitar", "trippy 60s rock")),
    # metal
    ("heavy metal", "metal", ("heavy metal with fast guitar solos and powerful vocals", "classic heavy metal")),
    ("metalcore", "metal", ("metalcore with breakdowns, screams and clean choruses", "modern metalcore")),
    ("death metal", "metal", ("death metal with growled vocals and blast beats", "brutal death metal")),
    ("black metal", "metal", ("black metal with tremolo guitars and shrieked vocals", "raw black metal")),
    ("nu metal", "metal", ("nu metal with downtuned riffs and rap vocals", "2000s nu metal")),
    ("thrash metal", "metal", ("thrash metal with fast palm muted riffs", "80s thrash")),
    # jazz
    ("jazz", "jazz", ("jazz with saxophone, upright bass and swing drums", "a jazz combo")),
    ("smooth jazz", "jazz", ("smooth jazz with mellow saxophone", "easy listening jazz")),
    ("bebop", "jazz", ("fast bebop jazz with virtuosic solos", "50s bebop")),
    ("jazz fusion", "jazz", ("jazz fusion with electric instruments and complex grooves", "jazz rock fusion")),
    ("big band", "jazz", ("big band swing with a brass section", "swing era orchestra")),
    # blues
    ("blues", "blues", ("blues with expressive guitar and a 12 bar progression", "electric chicago blues")),
    ("delta blues", "blues", ("delta blues with acoustic slide guitar", "old acoustic blues")),
    # country and folk
    ("country", "country and folk", ("country music with twangy guitar and steel guitar", "nashville country song")),
    ("country pop", "country and folk", ("modern country pop with acoustic guitar and drums", "pop country hit")),
    ("bluegrass", "country and folk", ("bluegrass with banjo, fiddle and mandolin", "fast bluegrass picking")),
    ("folk", "country and folk", ("folk music with acoustic guitar and storytelling vocals", "singer songwriter folk")),
    ("americana", "country and folk", ("americana roots music", "rootsy alt country")),
    ("celtic", "country and folk", ("celtic folk with fiddle and tin whistle", "irish traditional music")),
    # classical
    ("classical", "classical", ("classical orchestral music", "a symphony orchestra")),
    ("piano classical", "classical", ("solo classical piano piece", "romantic era piano music")),
    ("neoclassical", "classical", ("modern neoclassical piano with strings", "minimal contemporary classical")),
    ("opera", "classical", ("opera with operatic soprano or tenor singing", "classical aria")),
    ("choral", "classical", ("choral music sung by a choir", "a cappella choir")),
    ("baroque", "classical", ("baroque music with harpsichord and strings", "bach style baroque")),
    # gospel and worship
    ("gospel", "gospel and worship", ("gospel music with a choir and organ", "black gospel praise")),
    ("worship", "gospel and worship", ("contemporary christian worship song", "praise and worship ballad")),
    ("nasheed", "gospel and worship", ("islamic nasheed with vocals and no instruments", "a cappella nasheed")),
    ("qawwali", "gospel and worship", ("qawwali sufi devotional music with harmonium and tabla", "pakistani qawwali")),
    # asian
    ("k-pop", "asian", ("k-pop with polished production and korean vocals", "korean idol pop")),
    ("j-pop", "asian", ("j-pop with japanese vocals", "japanese pop song")),
    ("anime", "asian", ("anime opening song with energetic rock and japanese vocals", "anime theme")),
    ("city pop", "asian", ("japanese city pop from the 80s", "funky retro city pop")),
    ("c-pop", "asian", ("mandarin chinese pop song", "mandopop ballad")),
    ("bollywood", "asian", ("bollywood film song with hindi vocals", "indian filmi music")),
    ("punjabi", "asian", ("punjabi music with dhol beats and punjabi vocals", "bhangra")),
    ("indian classical", "asian", ("indian classical music with sitar and tabla", "hindustani raga")),
    ("opm", "asian", ("filipino opm pop ballad", "original pilipino music")),
    # middle eastern
    ("arabic pop", "middle eastern", ("arabic pop with oud, darbuka and arabic vocals", "middle eastern pop song")),
    ("khaleeji", "middle eastern", ("khaleeji gulf arabic music", "gulf arabic song with clapping")),
    ("rai", "middle eastern", ("rai algerian pop music", "north african rai")),
    ("mahraganat", "middle eastern", ("egyptian mahraganat with autotuned vocals and electro shaabi beats", "egyptian street electro")),
    ("turkish pop", "middle eastern", ("turkish pop music", "turkish song")),
    # world
    ("flamenco", "world", ("flamenco with spanish guitar, palmas and passionate vocals", "spanish flamenco")),
    ("fado", "world", ("portuguese fado with portuguese guitar", "melancholic fado")),
    ("polka", "world", ("polka with accordion and oompah rhythm", "european polka")),
    ("chanson", "world", ("french chanson", "classic french song")),
    # soundtrack
    ("cinematic", "soundtrack", ("epic cinematic orchestral film score", "trailer music with big drums")),
    ("video game", "soundtrack", ("video game soundtrack", "game background music")),
    ("musical theatre", "soundtrack", ("broadway musical theatre song", "show tune")),
)


def check() -> None:
    """Fails at import if the table above breaks a rule the app relies on."""
    seen: set[str] = set()
    for name, family, sentences in GENRES:
        if not (0 < len(name) <= 40) or name != name.strip().lower() or name in seen:
            raise ValueError(f"bad or repeated genre {name!r}")
        if not sentences or any(not s or len(s) > 200 for s in sentences):
            raise ValueError(f"bad sentences for {name!r}")
        if family not in FAMILIES:
            raise ValueError(f"{name!r} has unknown family {family!r}")
        seen.add(name)


check()
