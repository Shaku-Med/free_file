-- MusicBrainz genres of each identified song, best first, looked up by the app
-- the first time the song needs them. Only the ones StemsAPI's listener agrees
-- with reach a file, under files.metadata.sound.exact_genres. Null means not
-- looked up yet.
alter table public.acoustid_recordings
  add column if not exists genres text[] null;
