import { NextResponse } from 'next/server';
import { stealthFetch } from '@/lib/stealthFetch';
import { cachedSource, isStale, peekSource, seedSource } from '@/lib/sourceCache';
import { buildPayload, clearPayload, getPayload, readSnapshot, writeSnapshot, type Payload, type RegionCameras } from '@/lib/cctv-snapshot';
import { createPool } from '@/lib/fetch-pool';

export const maxDuration = 60;
import { fetchAsfinagCameras } from './asfinag';
import { fetchNetherlandsCameras } from './netherlands';
import { fetchBulgariaCameras } from './bulgaria';
import { fetchGreeceCameras } from './greece';
import { fetchSerbiaCameras } from './serbia';
import { fetchMacedoniaCameras } from './macedonia';
import { fetchTurkeyCameras } from './turkey';
import { fetchRomaniaCameras } from './romania';
import { fetchAustraliaCameras } from './australia';
import { fetchItalyCameras } from './italy';
import { fetchCzechiaCameras } from './czechia';
import { fetchSlovakiaCameras } from './slovakia';
import { fetchGermanyCameras } from './germany';
import { fetchFranceCameras } from './france';
import { fetchSpainCameras } from './spain';
import { fetchPolandCameras } from './poland';
import { fetchJapanCameras } from './japan';
import { fetchSwitzerlandCameras } from './switzerland';
import { fetchFinlandCameras } from './finland';
import { fetchSwedenCameras } from './sweden';
import { fetchHongKongCameras } from './hongkong';
import { fetchSingaporeCameras } from './singapore';
import { fetchLondonCameras } from './london';
import { fetchIrelandCameras } from './ireland';
import { fetchJapanRiverCameras } from './japan-rivers';
import { fetchMeteoSwissCameras } from './meteoswiss';
import { fetchGlerlCameras } from './glerl';
import { fetchNpsCameras } from './nps';
import { fetchEsoCameras } from './eso';
import { fetchNpsParkCameras } from './nps-parks';
import { fetchJapanParkCameras } from './japan-parks';
import { fetchShizuokaCameras } from './shizuoka';
import { fetchMackinacCameras } from './mackinac';
import { fetchWellingtonCameras } from './wellington';
import { fetchToprCameras } from './topr';
import { fetchSloveniaCameras } from './slovenia';
import { fetchCroatiaCameras } from './croatia';
import { fetchUtahCameras } from './utah';
import { fetchIcelandCameras } from './iceland';
import { fetchTaiwanCameras } from './taiwan';
import { fetchThailandCameras } from './thailand';
import { fetchAsiaLiveCameras } from './asia-live';
import { fetchNewZealandCameras } from './newzealand';
import { fetchLithuaniaCameras } from './lithuania';
import { fetchEdmontonCameras } from './edmonton';
import { fetchOntarioCameras } from './ontario';
import { fetchAlbertaCameras } from './alberta';
import { fetchOregonCameras } from './oregon';
import { fetchMichiganCameras } from './michigan';
import { fetchIndianaCameras } from './indiana';
import { fetchNevadaCameras } from './nevada';
import { fetchLouisianaCameras } from './louisiana';
import { fetchFloridaCameras } from './florida';
import { fetchGeorgiaCameras } from './georgia';
import { fetchNorthCarolinaCameras } from './northcarolina';
import { fetchArizonaCameras } from './arizona';
import { fetchTexasCameras } from './texas';
import { fetchAlabamaCameras } from './alabama';
import { fetchAlaskaCameras } from './alaska';
import { fetchArkansasCameras } from './arkansas';
import { fetchColoradoCameras } from './colorado';
import { fetchConnecticutCameras } from './connecticut';
import { fetchDcCameras } from './dc';
import { fetchDelawareCameras } from './delaware';
import { fetchIdahoCameras } from './idaho';
import { fetchIllinoisCameras } from './illinois';
import { fetchIowaCameras } from './iowa';
import { fetchKansasCameras } from './kansas';
import { fetchKentuckyCameras } from './kentucky';
import { fetchMarylandCameras } from './maryland';
import { fetchMassachusettsCameras } from './massachusetts';
import { fetchMinnesotaCameras } from './minnesota';
import { fetchMississippiCameras } from './mississippi';
import { fetchMissouriCameras } from './missouri';
import { fetchMontanaCameras } from './montana';
import { fetchNebraskaCameras } from './nebraska';
import { fetchNewEnglandCameras } from './newengland';
import { fetchNewMexicoCameras } from './newmexico';
import { fetchNewYorkCameras } from './newyork';
import { fetchNewJerseyCameras } from './new-jersey';
import { fetchNorthDakotaCameras } from './northdakota';
import { fetchOhioCameras } from './ohio';
import { fetchOklahomaCameras } from './oklahoma';
import { fetchPennsylvaniaCameras } from './pennsylvania';
import { fetchSouthCarolinaCameras } from './southcarolina';
import { fetchSouthDakotaCameras } from './southdakota';
import { fetchTennesseeCameras } from './tennessee';
import { fetchVirginiaCameras } from './virginia';
import { fetchWSDOTCameras } from './washington';
import { fetchCaltransCameras } from './california';
import { fetchSeattleCameras } from './seattle';
import { fetchWestVirginiaCameras } from './westvirginia';
import { fetchWisconsinCameras } from './wisconsin';
import { fetchWyomingCameras } from './wyoming';
import { fetchEastAsiaCameras, fetchSeAsiaCameras, fetchWestAsiaCameras } from './opencctv';
import {
  fetchLatamLiveCameras,
  fetchAfricaLiveCameras,
  fetchEuropeLiveCameras,
} from './world-live';
import {
  fetchNlPublicWebcams,
  fetchEuropePublicWebcams,
  fetchAmericasPublicWebcams,
  fetchRestPublicWebcams,
} from './public-webcams';

/**
 * OSIRIS — Worldwide CCTV Camera API v2
 * Viewport-aware: pass ?region=xx to load cameras for specific regions
 * Supports: uk, us-east, us-west, canada, europe, asia, plus one region per US state
 * Or pass ?lat=x&lng=y&radius=5 for proximity-based loading
 */

// ═══ CAMERA SOURCE DEFINITIONS ═══

// ── UK: Transport for London JamCams ──
// Lives in its own module now: ./london (TfL's keyless Unified API list,
// cameras TfL flags unavailable left out, each camera's MP4 clip wired).

// ── US-WEST: WSDOT Washington State + Caltrans California ──
// Both live in their own modules now: ./washington (WSDOT's FeatureServer,
// after the old cameras.json endpoint went 404) and ./california (Caltrans,
// which also wires each row's published HLS stream — see those files).

/**
 * One sub-source of a multi-source region, fetched with a single retry.
 *
 * These blocks swallowed every failure. A region returns whatever it managed
 * to collect, and sourceCache stores a non-empty result as a success — so one
 * blip on one source cached the region without it for the full TTL, with
 * nothing in the log to say which one went missing. Quebec disappeared from
 * Canada that way for half an hour while its own endpoint was answering in
 * 300ms. The retry catches the blip; the warning means a real outage is
 * visible instead of silent.
 */
async function subSource(label: string, url: string, timeoutMs: number) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await stealthFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return await res.json();
      /* A 4xx is a decision, not a blip: a retired endpoint answers 404 just
         as fast the second time. Retrying them only spent the region's budget
         — Montreal (403) and Alberta (400) between them pushed Canada past
         12s, so the whole country came back empty on a cold cache. */
      if (res.status >= 400 && res.status < 500) {
        console.warn(`[OSIRIS] ${label} returned ${res.status} — absent from this refresh, not retried`);
        return null;
      }
      if (attempt === 2) console.warn(`[OSIRIS] ${label} returned ${res.status} — absent from this refresh`);
    } catch (e) {
      if (attempt === 2) console.warn(`[OSIRIS] ${label} failed — absent from this refresh:`, e instanceof Error ? e.message : e);
    }
  }
  return null;
}

// ── CANADA: Ottawa, Toronto, Montreal, Quebec ──
async function fetchCanadaCameras(): Promise<any[]> {
  const cams: any[] = [];

  /* All seven run at once. Awaited one after another their timeouts summed
     to well over the 12s the route allows a region, so Canada kept coming
     back empty and only filled in on a later poll — the whole country
     looked like it was failing to load. They share nothing, so there was
     never a reason to queue them. */
  const [ottawa, quebec, ontario, alberta, toronto, drivebc] = await Promise.all([
    subSource('City of Ottawa', 'https://traffic.ottawa.ca/beta/camera_list', 12000),
    subSource('Quebec 511', 'https://ws.mapserver.transports.gouv.qc.ca/swtq?service=wfs&version=2.0.0&request=getfeature&typename=ms:infos_cameras&outfile=Camera&srsname=EPSG:4326&outputformat=geojson', 10000),
    /* Ontario and Alberta page through their 511 sites' own camera lists and
       keep their last good index when a refresh fails; see ./ontario. */
    fetchOntarioCameras(),
    fetchAlbertaCameras(),
    subSource('City of Toronto', 'https://ckan0.cf.opendata.inter.prod-toronto.ca/dataset/a3309088-5fd4-4d34-8297-77c8301840ac/resource/4a568300-c7f8-496d-b150-dff6f5dc6d4f/download/traffic-camera-list-4326.geojson', 10000),
    /* www and the trailing slash both matter: the bare host redirects to
       www without the slash, and that answers 404. */
    subSource('DriveBC', 'https://www.drivebc.ca/api/webcams/', 10000),
  ]);


  // Ottawa Municipal Cameras (Comprehensive)
  {
    const data = ottawa;
    if (data) {
      for (const cam of (data || [])) {
        if (!cam.latitude || !cam.longitude) continue;
        cams.push({
          id: `ottawa-muni-${cam.id}`, lat: cam.latitude, lng: cam.longitude,
          name: cam.description || 'Ottawa Traffic Camera', city: 'Ottawa', country: 'Canada',
          feed_url: `https://traffic.ottawa.ca/map/camera?id=${cam.number || cam.id}`, source: 'City of Ottawa',
        });
      }
    }
  }

  // Quebec 511 (Comprehensive - covers Montreal, Quebec City, highways)
  {
    const data = quebec;
    if (data) {
      for (const feature of (data.features || [])) {
        const coords = feature.geometry?.coordinates;
        const p = feature.properties;
        if (!coords || !p || !p.IDEcamera) continue;
        
        cams.push({
          id: `quebec511-${p.IDEcamera}`, lat: coords[1], lng: coords[0],
          name: p.DescriptionLocalisationEn || p.DescriptionLocalisationFr || 'Quebec 511 Camera', city: p.NomRegionDiffusion || 'Quebec', country: 'Canada',
          stream_url: p.URL_FLUX_DONNEE ? p.URL_FLUX_DONNEE.replace('FenetreVideo.html', 'camera.ashx') + '&format=mp4' : `https://www.quebec511.info/Carte/Fenetres/camera.ashx?id=${p.IDEcamera}&format=mp4`,
          stream_type: 'mp4',
          source: 'Quebec 511',
        });
      }
    }
  }

  /* Ontario 511 (MTO highway cameras) and Alberta 511.
     Ville de Montréal's own feed used to sit here too. The city has retired
     it: the address redirects to Québec 511, whose cameras above cover
     Montréal, and the pictures it served stopped updating. */
  cams.push(...ontario, ...alberta);

  // Toronto Open Data Municipal Traffic Cameras
  {
    const data = toronto;
    if (data) {
      for (const feature of (data.features || [])) {
        let coords = feature.geometry?.coordinates;
        if (Array.isArray(coords) && Array.isArray(coords[0])) coords = coords[0];
        const p = feature.properties;
        if (!coords || !p || !p.IMAGEURL) continue;
        cams.push({
          id: `tor-open-${p.REC_ID}`, lat: coords[1], lng: coords[0],
          name: `${p.MAINROAD} / ${p.CROSSROAD}`, city: 'Toronto', country: 'Canada',
          feed_url: p.IMAGEURL, source: 'City of Toronto',
        });
      }
    }
  }

  // British Columbia HighwayCams (Live JSON API)
  {
    const data = drivebc;
    if (data) {
      for (const cam of (data || [])) {
        if (!cam.location?.coordinates || !cam.links?.imageDisplay) continue;
        const [lng, lat] = cam.location.coordinates;
        cams.push({
          id: `bc-cam-${cam.id}`, lat, lng,
          name: cam.name || cam.caption || 'BC Highway Camera', city: 'British Columbia', country: 'Canada',
          feed_url: `https://www.drivebc.ca${cam.links.imageDisplay}`, source: 'DriveBC',
        });
      }
    }
  }

  return cams.filter((c: any) => c.lat && c.lng);
}

/* US-Central's only source used to be Illinois via travelmidwest's
   cameraReport.json, which now answers 200 with no cameras at all — IDOT's
   inventory has left that feed. ./illinois serves the state from IDOT's own
   ArcGIS layer, and every other central state has a region of its own now,
   so the bucket is retired rather than kept as a source that can only ever
   contribute nothing. */

// ── US-EAST: curated cameras with no state feed of their own ──
// (Ohio's ODOT inventory is ./ohio, DC's is ./dc; Florida and Georgia retired to their own regions.)
async function fetchUSEastCameras(): Promise<any[]> {
  const cams: any[] = [];

  // Butler County, OH (from redhunt45 fork)
  cams.push(
    {
      id: 'butler-oh-hamilton', lat: 39.3988617, lng: -84.5595353,
      name: 'Hamilton, OH', city: 'Hamilton', country: 'US',
      feed_url: 'https://gsccam.butlersheriff.org/axis-cgi/jpg/image.cgi',
      external_url: 'https://gsccam.butlersheriff.org/camera/index.html#/video',
      source: 'Butler County, OH',
    },
    {
      id: 'butler-oh-129-747', lat: 39.381435, lng: -84.438423,
      name: 'OH-129 at 747', city: 'Butler County', country: 'US',
      feed_url: 'https://towercam.butlersheriff.org/axis-cgi/jpg/image.cgi',
      external_url: 'https://towercam.butlersheriff.org/aca/index.html#view',
      source: 'Butler County, OH',
    },
  );

  // Cincinnati, OH (from redhunt45 fork)
  cams.push(
    {
      id: 'cincinnati-cincyvision-yt', lat: 39.089101, lng: -84.527943,
      name: 'CincyVision YT', city: 'Cincinnati', country: 'US',
      external_url: 'https://www.youtube.com/@AaronPreslin/live',
      source: 'Cincinnati, OH',
    },
    {
      id: 'cincinnati-covington-earthcam', lat: 39.090510, lng: -84.510413,
      name: 'Cincinnati-Covington EarthCam', city: 'Covington', country: 'US',
      external_url: 'https://www.earthcam.com/usa/kentucky/covington/?cam=covington',
      source: 'Cincinnati, OH',
    },
  );
  /* Florida used to be fetched here from fl511.com/api/v2/cameras. That
     endpoint has returned 404 for some time — and because the block tested
     `res.ok` before doing anything, it failed without even reaching a catch.
     ./florida now serves the state from the working IBI index; this is left
     out rather than kept as a source that can only ever contribute nothing. */


  return cams.filter((c: any) => c.lat && c.lng);
}

// ── EUROPE: Netherlands, Germany, France ──
async function fetchEuropeCameras(): Promise<any[]> {
  const cams: any[] = [];

  /* The Netherlands used to be fetched here from opendata.ndw.nu/cameras.json.
     NDW retired that dataset and it 404s; ./netherlands now serves the country
     from the Rijkswaterstaat feed, which is still published. */
  try {
    cams.push(...await fetchNetherlandsCameras());
  } catch (e) {
    console.warn('[OSIRIS] Netherlands cameras failed — absent from this refresh:', e instanceof Error ? e.message : e);
  }

  cams.push(...await fetchAsfinagCameras());

  return cams.filter((c: any) => c.lat && c.lng);
}

// ── ASIA/PACIFIC ──
async function fetchAsiaCameras(): Promise<any[]> {
  const cams: any[] = [];

  // Singapore Live Traffic Images
  cams.push(...await fetchSingaporeCameras());

  return cams;
}


// ── MIDDLE EAST: Israel, Lebanon ──
async function fetchMiddleEastCameras(): Promise<any[]> {
  const cams: any[] = [];
  
  // Israel Curated (Embedded)
  cams.push(
    {
      id: 'il-israel-multicam', lat: 32.0853, lng: 34.7818,
      name: 'Israel Multi-Cam (Live)', city: 'Tel Aviv', country: 'Israel',
      stream_url: 'https://www.youtube.com/embed/gmtlJ_m2r5A?autoplay=1&mute=1',
      stream_type: 'iframe',
      source: 'YouTube Live',
    },
    {
      id: 'il-jerusalem-live', lat: 31.7767, lng: 35.2345,
      name: 'Jerusalem Western Wall', city: 'Jerusalem', country: 'Israel',
      stream_url: 'https://www.youtube.com/embed/77akujLn4k8?autoplay=1&mute=1',
      stream_type: 'iframe',
      source: 'YouTube Live',
    }
  );

  // Lebanon Curated (Embedded)
  cams.push(
    {
      id: 'lb-beirut-skyline', lat: 33.8938, lng: 35.5018,
      name: 'Beirut Skyline Live', city: 'Beirut', country: 'Lebanon',
      stream_url: 'https://www.youtube.com/embed/qJf4NqPKLjI?autoplay=1&mute=1',
      stream_type: 'iframe',
      source: 'YouTube Live',
    },
    {
      id: 'lb-me-multicam', lat: 33.2721, lng: 35.2033,
      name: 'Middle East Multi-Cam (Live)', city: 'Regional', country: 'Middle East',
      stream_url: 'https://www.youtube.com/embed/oxT5R6I0N6E?autoplay=1&mute=1',
      stream_type: 'iframe',
      source: 'YouTube Live',
    }
  );

  return cams;
}

// ═══ REGION MAPPING ═══
/** Camera records are shaped per source; only `source` is read back here. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RegionFetcher = () => Promise<any[]>;

const RAW_REGION_FETCHERS: Record<string, RegionFetcher> = {
  'middle-east': fetchMiddleEastCameras,
  'uk': fetchLondonCameras,
  'ireland': fetchIrelandCameras,
  'slovenia': fetchSloveniaCameras,
  'croatia': fetchCroatiaCameras,
  'us-west': async () => { const [w, c] = await Promise.all([fetchWSDOTCameras(), fetchCaltransCameras()]); return [...w, ...c]; },
  'us-east': fetchUSEastCameras,
  'canada': fetchCanadaCameras,
  'europe': fetchEuropeCameras,
  'netherlands': fetchNetherlandsCameras,
  'asia': fetchAsiaCameras,
  'bulgaria': fetchBulgariaCameras,
  'greece': fetchGreeceCameras,
  'serbia': fetchSerbiaCameras,
  'macedonia': fetchMacedoniaCameras,
  'turkey': fetchTurkeyCameras,
  'romania': fetchRomaniaCameras,
  'australia': fetchAustraliaCameras,
  'italy': fetchItalyCameras,
  'czechia': fetchCzechiaCameras,
  'slovakia': fetchSlovakiaCameras,
  'germany': fetchGermanyCameras,
  'france': fetchFranceCameras,
  'spain': fetchSpainCameras,
  'poland': fetchPolandCameras,
  'japan': fetchJapanCameras,
  'japan-rivers': fetchJapanRiverCameras,
  'switzerland': fetchSwitzerlandCameras,
  'finland': fetchFinlandCameras,
  'sweden': fetchSwedenCameras,
  'hongkong': fetchHongKongCameras,
  'utah': fetchUtahCameras,
  'iceland': fetchIcelandCameras,
  'taiwan': fetchTaiwanCameras,
  'thailand': fetchThailandCameras,
  'asia-live': fetchAsiaLiveCameras,
  'newzealand': fetchNewZealandCameras,
  'lithuania': fetchLithuaniaCameras,
  'edmonton': fetchEdmontonCameras,
  'oregon': fetchOregonCameras,
  'michigan': fetchMichiganCameras,
  'indiana': fetchIndianaCameras,
  'nevada': fetchNevadaCameras,
  'louisiana': fetchLouisianaCameras,
  'florida': fetchFloridaCameras,
  'georgia': fetchGeorgiaCameras,
  'northcarolina': fetchNorthCarolinaCameras,
  'arizona': fetchArizonaCameras,
  'texas': fetchTexasCameras,
  'alabama': fetchAlabamaCameras,
  'alaska': fetchAlaskaCameras,
  'arkansas': fetchArkansasCameras,
  'colorado': fetchColoradoCameras,
  'connecticut': fetchConnecticutCameras,
  'dc': fetchDcCameras,
  'delaware': fetchDelawareCameras,
  'idaho': fetchIdahoCameras,
  'illinois': fetchIllinoisCameras,
  'iowa': fetchIowaCameras,
  'kansas': fetchKansasCameras,
  'kentucky': fetchKentuckyCameras,
  'maryland': fetchMarylandCameras,
  'massachusetts': fetchMassachusettsCameras,
  'minnesota': fetchMinnesotaCameras,
  'mississippi': fetchMississippiCameras,
  'missouri': fetchMissouriCameras,
  'montana': fetchMontanaCameras,
  'nebraska': fetchNebraskaCameras,
  'newengland': fetchNewEnglandCameras,
  'newmexico': fetchNewMexicoCameras,
  'newyork': fetchNewYorkCameras,
  /* The NJ Turnpike Authority's Turnpike and Garden State Parkway cameras. */
  'new-jersey': fetchNewJerseyCameras,
  'northdakota': fetchNorthDakotaCameras,
  'ohio': fetchOhioCameras,
  'oklahoma': fetchOklahomaCameras,
  'pennsylvania': fetchPennsylvaniaCameras,
  'southcarolina': fetchSouthCarolinaCameras,
  'southdakota': fetchSouthDakotaCameras,
  'tennessee': fetchTennesseeCameras,
  'virginia': fetchVirginiaCameras,
  'seattle': fetchSeattleCameras,
  'westvirginia': fetchWestVirginiaCameras,
  'wisconsin': fetchWisconsinCameras,
  'wyoming': fetchWyomingCameras,
  'eastasia': fetchEastAsiaCameras,
  'seasia': fetchSeAsiaCameras,
  'westasia': fetchWestAsiaCameras,
  'latam-live': fetchLatamLiveCameras,
  'africa-live': fetchAfricaLiveCameras,
  'europe-live': fetchEuropeLiveCameras,
  /* Webcams their operators broadcast publicly. Registered here
     only — fetchEuropeCameras must not call these too, or every one of them
     lands on the map twice (GET concatenates regions without deduping on id). */
  'public-webcams-nl': fetchNlPublicWebcams,
  'public-webcams-europe': fetchEuropePublicWebcams,
  'public-webcams-americas': fetchAmericasPublicWebcams,
  'public-webcams-rest': fetchRestPublicWebcams,
  /* Scenic bundle ported from upstream OSIRIS #576/#577/#579 (2026-12-28):
     weather and observatory webcams — MeteoSwiss's 360° panoramas, NOAA's
     Great Lakes webcams, the National Park Service's air-quality and park
     webcams, ESO's Paranal webcam — plus Japan's national-park cameras,
     Shizuoka's Mount Fuji / coast cameras, the Mackinac Bridge, Wellington
     Harbour's entrance and TOPR's Tatra cameras. */
  'meteoswiss': fetchMeteoSwissCameras,
  'glerl': fetchGlerlCameras,
  'nps': fetchNpsCameras,
  'eso': fetchEsoCameras,
  'nps-parks': fetchNpsParkCameras,
  'japan-parks': fetchJapanParkCameras,
  'shizuoka': fetchShizuokaCameras,
  'mackinac': fetchMackinacCameras,
  'wellington': fetchWellingtonCameras,
  'topr': fetchToprCameras,
};

/**
 * Every region is served from the shared source cache.
 *
 * Six of these modules cached themselves and thirty-three did not, which meant
 * a request with no `region` refetched thirty-three upstreams live — several of
 * them megabytes, two of them long dead. Under real traffic that is one
 * outbound fetch storm per visitor. Caching here rather than in each module
 * means a source added later cannot forget to do it.
 */
const REGION_FETCHERS: Record<string, RegionFetcher> = Object.fromEntries(
  Object.entries(RAW_REGION_FETCHERS).map(([region, fetcher]) => [
    region,
    cachedSource(`cctv:${region}`, fetcher),
  ]),
);

/**
 * A region that will not answer must not hold the other forty-seven hostage.
 * The abandoned fetch keeps running inside the cache, so the frame it was
 * fetching lands in time for the next request rather than being thrown away —
 * this drops a slow region from the current response, not from the map.
 */
const REGION_BUDGET_MS = 12_000;
// Florida, Georgia and Illinois page through thousands of records and take longer on a cold cache.
const PAGED_REGION_BUDGET_MS = 30_000;
// Mississippi harvests ~458 per-site pages per refresh: at the standard 12s
// budget its refresh was abandoned every time, and on serverless the
// abandoned work froze with the response, so the state never landed at all.
// Ireland is here for the same reason: TII's GraphQL answers a cold
// production request slowly enough that the 12s budget abandoned every
// refresh and the region never landed (observed 2026-11-20).
const SLOW_REGIONS = new Set(['florida', 'georgia', 'illinois', 'mississippi', 'texas', 'japan-rivers', 'ireland', 'japan-parks']);

/**
 * Regions are fetched a few at a time, not all forty-eight at once.
 *
 * Several regions fan out again to their own sub-sources, so the old
 * all-at-once dispatch opened well over sixty simultaneous connections and
 * the upstreams started failing on connect. Every host that timed out that
 * way answered in under a second when asked on its own, and because a failed
 * region caches empty for a minute, one storm kept the same regions missing
 * from response after response. Queued regions still run; they just wait
 * their turn, and whatever misses the deadline lands in the cache for the
 * next caller.
 */
/**
 * How long a response waits on regions it does not already have.
 *
 * A catalogue that already holds 35,000 cameras must not be held hostage by
 * one upstream that hangs. A stuck region does exactly that — it burns the full
 * slot budget on every attempt — and waiting on it turned a 0.2s response
 * into a 12s one for every visitor, which is what made the cameras take so
 * long to appear. With cameras already in hand, wait only briefly for the
 * stragglers and let the rest land in the cache for the next caller. With
 * nothing in hand there is nothing to show anyway, so a cold start still
 * waits properly rather than returning an empty map.
 */
const WARM_GRACE_MS = 2_000;

const REGION_CONCURRENCY = 4;
const regionPool = createPool(REGION_CONCURRENCY);

/**
 * Regions whose upstream is timing out or returning empty get a cooldown so
 * they stop burning pool slots every 60 seconds.  The cooldown is lifted once
 * the backoff window expires, letting the next scheduled refresh try again.
 */
const BACKOFF_MS = 5 * 60 * 1000; // 5 minutes
const backedOff = new Map<string, number>();

/**
 * One refresh per region at a time, and never an unbounded slot.
 *
 * A pool slot held by an upstream that never answers is worse than the storm
 * it replaced: four of those and the catalogue stops refreshing entirely. The
 * budget guarantees the slot comes back. The abandoned fetch keeps running
 * inside the source cache, where it costs no slot and still lands for the
 * next caller. Sharing one refresh per region also stops a hundred
 * simultaneous visitors queueing a hundred copies of the same work.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const refreshing = new Map<string, Promise<any[]>>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function refreshRegion(region: string): Promise<any[]> {
  /* If this region recently timed out, skip it entirely until the backoff
     window expires.  This stops a down upstream from burning a pool slot
     every 60s and clogging the event loop with 12s waits. */
  const cooldownUntil = backedOff.get(region);
  if (cooldownUntil && Date.now() < cooldownUntil) {
    return Promise.resolve([]);
  }

  const existing = refreshing.get(region);
  if (existing) return existing;

  const started = regionPool.run(async () => {
    const budgetMs = SLOW_REGIONS.has(region) ? PAGED_REGION_BUDGET_MS : REGION_BUDGET_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      return await Promise.race([
        REGION_FETCHERS[region](),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        new Promise<any[]>(resolve => {
          timer = setTimeout(() => {
            timedOut = true;
            console.warn(`[OSIRIS] cctv:${region} over ${budgetMs}ms — backing off for 300s`);
            backedOff.set(region, Date.now() + BACKOFF_MS);
            resolve([]);
          }, budgetMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      /* If the fetch succeeded (did not time out), clear any lingering backoff
         so a recovered upstream is used immediately. */
      if (!timedOut) backedOff.delete(region);
    }
  }).finally(() => { refreshing.delete(region); });

  refreshing.set(region, started);
  return started;
}

const ALL_REGIONS = () => Object.keys(REGION_FETCHERS);

/** Everything currently held, stale included — what gets written to disk. */
function currentRegions(): RegionCameras {
  const regions: RegionCameras = {};
  for (const region of ALL_REGIONS()) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cameras = peekSource<any>(`cctv:${region}`, true);
    if (cameras?.length) regions[region] = cameras;
  }
  return regions;
}

/** Serialise and compress the whole-world response once, not per request. */
function rebuildPayload(): Payload | undefined {
  const regions = currentRegions();
  const held = Object.keys(regions);
  if (!held.length) return undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cameras: any[] = [];
  const sources: Record<string, number> = {};
  for (const region of ALL_REGIONS()) {
    for (const camera of regions[region] ?? []) {
      cameras.push(camera);
      const label = String(camera.source ?? 'unknown');
      sources[label] = (sources[label] || 0) + 1;
    }
  }
  return buildPayload({
    cameras,
    total: cameras.length,
    sources,
    regions: ALL_REGIONS(),
    pendingRegions: ALL_REGIONS().filter(region => !regions[region]),
    timestamp: new Date().toISOString(),
  }, cameras.length, held.length === ALL_REGIONS().length);
}

const PERSIST_EVERY_MS = 60_000;
let lastPersistedAt = 0;
let lastPersistedTotal = 0;

/**
 * Saves only ever move forwards.
 *
 * A boot that starts empty reaches its first request with a handful of
 * cameras, and writing that would replace a good saved catalogue with a
 * near-empty one — the next boot would then restore almost nothing. The
 * restore seeds the high-water mark, so a fresh process cannot regress what
 * an earlier one already learned.
 */
async function persistCatalogue() {
  const cameras = Object.values(currentRegions()).reduce((n, list) => n + list.length, 0);
  if (cameras <= lastPersistedTotal) return;
  if (Date.now() - lastPersistedAt < PERSIST_EVERY_MS) return;
  lastPersistedAt = Date.now();
  lastPersistedTotal = cameras;
  try {
    await writeSnapshot(currentRegions());
  } catch (error) {
    console.warn('[OSIRIS] Could not save the camera catalogue:', error);
  }
}

/**
 * Fill the catalogue before the first visitor arrives, rather than because of
 * one. Without this the first request after a deploy pays the whole cold
 * fan-out and still returns a partial map; with it the pool has usually
 * finished by the time anyone asks. Called from instrumentation at boot.
 */
let restoring: Promise<void> | undefined;

/**
 * Load the saved catalogue into this module, once.
 *
 * The request handler owns this rather than the boot hook: Next loads
 * instrumentation in its own module graph, so a catalogue restored there
 * populated a different copy of these caches and every request still started
 * from nothing. Reading ~2MB from disk costs a few milliseconds and makes the
 * first request as fast as the thousandth.
 */
function ensureRestored(): Promise<void> {
  restoring ??= (async () => {
    const saved = await readSnapshot();
    if (!saved) return;
    let cameras = 0;
    for (const [region, list] of Object.entries(saved.regions)) {
      if (region in REGION_FETCHERS) { seedSource(`cctv:${region}`, list); cameras += list.length; }
    }
    rebuildPayload();
    lastPersistedTotal = cameras;
    console.log(`[OSIRIS] Camera catalogue restored: ${cameras} cameras from disk`);
  })().catch(error => { console.warn('[OSIRIS] Could not restore the camera catalogue:', error); });
  return restoring;
}

export async function warmCctvCatalog() {
  await ensureRestored();
  // Then bring it up to date, and save whatever it became.
  await collectRegions(ALL_REGIONS());
  rebuildPayload();
  await persistCatalogue();
}

/** Test seam — drops queued refreshes between cases. */
export function clearCctvRefreshes() {
  refreshing.clear();
  backedOff.clear();
  regionPool.reset();
  restoring = undefined;
  clearPayload();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function collectRegions(regions: string[]): Promise<{ cameras: Record<string, any[]>; pending: string[] }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cameras: Record<string, any[]> = {};
  const missing: string[] = [];

  for (const region of regions) {
    /* Stale cameras beat no cameras: a camera index goes out of date over
       weeks, so serving yesterday's positions while today's are fetched is
       always the better trade. The refresh runs behind the response. */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cached = peekSource<any>(`cctv:${region}`, true);
    if (cached) {
      cameras[region] = cached;
      if (isStale(`cctv:${region}`)) void refreshRegion(region).catch(() => {});
    } else {
      missing.push(region);
    }
  }
  if (!missing.length) return { cameras, pending: [] };

  const fetches = missing.map(region => refreshRegion(region)
    .then(result => { if (result.length) cameras[region] = result; })
    .catch(() => { /* the cache logs it and keeps the last good index */ }));

  const slowSingleRegion = missing.length === 1 && SLOW_REGIONS.has(missing[0]);
  const budget = Object.keys(cameras).length ? WARM_GRACE_MS : slowSingleRegion ? PAGED_REGION_BUDGET_MS : REGION_BUDGET_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, budget); });
  await Promise.race([Promise.all(fetches), deadline]);
  clearTimeout(timer);

  const pending = missing.filter(region => !cameras[region]);
  if (pending.length) console.warn(`[OSIRIS] cctv still filling: ${pending.join(", ")}`);
  return { cameras, pending };
}

// Determine which regions to fetch based on viewport bounds
function getRegionsForBounds(lat: number, lng: number, radius: number): string[] {
  const regions: string[] = [];
  // UK
  if (lat > 49 && lat < 61 && lng > -8 && lng < 2) regions.push('uk');
  // Ireland (TII) — explicit, since the broad europe box carries none of TII's cameras
  if (lat > 51.2 && lat < 55.5 && lng > -10.8 && lng < -5.8) regions.push('ireland');
  // Slovenia (DARS/DRSI) — explicit, since the broad europe box carries none of the NAP catalogue
  if (lat > 45.4 && lat < 47.0 && lng > 13.3 && lng < 16.7) regions.push('slovenia');
  // Croatia (HAK) — explicit, since the broad europe box carries none of HAK's cameras
  if (lat > 42.3 && lat < 46.6 && lng > 13.4 && lng < 19.5) regions.push('croatia');
  // US-East
  if (lat > 24 && lat < 49 && lng > -85 && lng < -66) regions.push('us-east');
  // US-West
  if (lat > 24 && lat < 49 && lng > -125 && lng < -100) regions.push('us-west');
  // Utah (UDOT) — explicit, since us-west only covers WA + CA
  if (lat > 36.9 && lat < 42.1 && lng > -114.2 && lng < -108.9) regions.push('utah');
  // Oregon (ODOT) — explicit, since us-west only covers WA + CA
  if (lat > 41.9 && lat < 46.3 && lng > -124.6 && lng < -116.4) regions.push('oregon');
  // Seattle (SDOT) — explicit, since us-west carries WSDOT + Caltrans only
  if (lat > 47.3 && lat < 47.9 && lng > -122.6 && lng < -122.1) regions.push('seattle');
  // Nevada (NDOT) — explicit, since us-west only covers WA + CA
  if (lat > 34.9 && lat < 42.1 && lng > -120.1 && lng < -113.9) regions.push('nevada');
  // Texas (TxDOT), including El Paso west of the central region.
  if (lat > 25.8 && lat < 36.6 && lng > -106.7 && lng < -93.4) regions.push('texas');
  /* Every state below has a region of its own now, so each is listed
     explicitly, the way Michigan and Indiana always were: the broad
     us-east / us-west boxes cover the territory but carry none of
     these agencies. */
  if (lat > 41.6 && lat < 48.3 && lng > -90.5 && lng < -82.1) regions.push('michigan');
  if (lat > 37.7 && lat < 41.9 && lng > -88.2 && lng < -84.6) regions.push('indiana');
  if (lat > 28.8 && lat < 33.1 && lng > -94.2 && lng < -88.6) regions.push('louisiana');
  if (lat > 24.4 && lat < 31.1 && lng > -87.7 && lng < -79.9) regions.push('florida');
  if (lat > 30.3 && lat < 35.1 && lng > -85.7 && lng < -80.8) regions.push('georgia');
  if (lat > 33.8 && lat < 36.6 && lng > -84.4 && lng < -75.4) regions.push('northcarolina');
  if (lat > 31.3 && lat < 37.1 && lng > -115.0 && lng < -109.0) regions.push('arizona');
  if (lat > 36.9 && lat < 42.5 && lng > -91.6 && lng < -87.5) regions.push('illinois');
  if (lat > 38.4 && lat < 42.0 && lng > -84.8 && lng < -80.5) regions.push('ohio');
  if (lat > 43.4 && lat < 49.4 && lng > -97.3 && lng < -89.4) regions.push('minnesota');
  if (lat > 40.4 && lat < 45.1 && lng > -79.8 && lng < -71.8) regions.push('newyork');
  if (lat > 38.85 && lat < 41.4 && lng > -75.6 && lng < -73.85) regions.push('new-jersey');
  if (lat > 39.7 && lat < 42.3 && lng > -80.6 && lng < -74.7) regions.push('pennsylvania');
  if (lat > 36.5 && lat < 39.5 && lng > -83.7 && lng < -75.2) regions.push('virginia');
  if (lat > 37.2 && lat < 40.6 && lng > -82.7 && lng < -77.8) regions.push('westvirginia');
  if (lat > 37.9 && lat < 39.7 && lng > -79.5 && lng < -75.0) regions.push('maryland');
  if (lat > 38.79 && lat < 39.0 && lng > -77.12 && lng < -76.9) regions.push('dc');
  if (lat > 38.4 && lat < 39.9 && lng > -75.8 && lng < -75.0) regions.push('delaware');
  if (lat > 41.0 && lat < 42.1 && lng > -73.8 && lng < -71.8) regions.push('connecticut');
  if (lat > 41.2 && lat < 42.9 && lng > -73.5 && lng < -69.9) regions.push('massachusetts');
  if (lat > 42.7 && lat < 47.5 && lng > -73.5 && lng < -66.9) regions.push('newengland');
  if (lat > 36.5 && lat < 39.2 && lng > -89.6 && lng < -82.0) regions.push('kentucky');
  if (lat > 34.9 && lat < 36.7 && lng > -90.3 && lng < -81.6) regions.push('tennessee');
  if (lat > 32.0 && lat < 35.2 && lng > -83.4 && lng < -78.5) regions.push('southcarolina');
  if (lat > 30.1 && lat < 35.1 && lng > -88.5 && lng < -84.9) regions.push('alabama');
  if (lat > 30.1 && lat < 35.0 && lng > -91.7 && lng < -88.1) regions.push('mississippi');
  if (lat > 33.0 && lat < 36.5 && lng > -94.6 && lng < -90.1) regions.push('arkansas');
  if (lat > 36.0 && lat < 40.6 && lng > -95.8 && lng < -89.1) regions.push('missouri');
  if (lat > 40.4 && lat < 43.5 && lng > -96.6 && lng < -91.0) regions.push('iowa');
  if (lat > 42.4 && lat < 47.1 && lng > -92.9 && lng < -86.8) regions.push('wisconsin');
  if (lat > 36.9 && lat < 40.1 && lng > -102.1 && lng < -94.6) regions.push('kansas');
  if (lat > 40.0 && lat < 43.0 && lng > -104.1 && lng < -95.3) regions.push('nebraska');
  if (lat > 42.5 && lat < 45.9 && lng > -104.1 && lng < -96.4) regions.push('southdakota');
  if (lat > 45.9 && lat < 49.0 && lng > -104.1 && lng < -96.7) regions.push('northdakota');
  if (lat > 33.6 && lat < 37.0 && lng > -103.0 && lng < -94.4) regions.push('oklahoma');
  if (lat > 36.9 && lat < 41.0 && lng > -109.1 && lng < -102.0) regions.push('colorado');
  if (lat > 31.3 && lat < 37.0 && lng > -109.1 && lng < -103.0) regions.push('newmexico');
  if (lat > 40.9 && lat < 45.0 && lng > -111.1 && lng < -104.0) regions.push('wyoming');
  if (lat > 44.3 && lat < 49.0 && lng > -116.1 && lng < -104.0) regions.push('montana');
  if (lat > 41.9 && lat < 49.0 && lng > -117.3 && lng < -111.0) regions.push('idaho');
  if (lat > 54.5 && lat < 71.4 && lng > -170.0 && lng < -129.9) regions.push('alaska');
  // Canada
  if (lat > 42 && lat < 70 && lng > -141 && lng < -52) regions.push('canada');
  if (lat > 53.3 && lat < 53.8 && lng > -114.0 && lng < -113.2) regions.push('edmonton');
  // Europe
  const inBulgaria = lat > 41 && lat < 44.5 && lng > 22 && lng < 29.5;
  const inGreece = lat > 34.5 && lat < 41.8 && lng > 19 && lng < 30;
  const inSerbia = lat > 42 && lat < 46.5 && lng > 18.8 && lng < 23.3;
  const inMacedonia = lat > 40.8 && lat < 42.8 && lng > 20.4 && lng < 23.2;
  const inRomania = lat > 43.5 && lat < 48.5 && lng > 20 && lng < 29.8;
  const inTurkey = lat > 35.5 && lat < 42.5 && lng > 25.5 && lng < 45;
  const inItaly = lat > 36 && lat < 47.5 && lng > 6.5 && lng < 18.5;
  const inCzechia = lat > 48.5 && lat < 51.1 && lng > 12 && lng < 18.9;
  const inSlovakia = lat > 47.7 && lat < 49.6 && lng > 16.8 && lng < 22.6;
  const inGermany = lat > 47 && lat < 55.1 && lng > 5.8 && lng < 15.1;
  const inFrance = lat > 42.3 && lat < 51.1 && lng > -5 && lng < 8.3;
  const inSpain = lat > 27 && lat < 43.8 && lng > -18.2 && lng < 4.4;
  const inPoland = lat > 49.0 && lat < 55.0 && lng > 14.1 && lng < 24.1;
  const inFinland = lat > 59.5 && lat < 70.1 && lng > 20 && lng < 31.6;
  const inLithuania = lat > 53.8 && lat < 56.5 && lng > 20.9 && lng < 26.9;
  const inIceland = lat > 63.0 && lat < 67.0 && lng > -25.0 && lng < -13.0;
  const inBalkans = inBulgaria || inGreece || inSerbia || inMacedonia || inRomania || inTurkey;
  const inWesternEurope = inItaly || inCzechia || inSlovakia || inGermany || inFrance || inSpain || inPoland || inFinland || inIceland || inLithuania;

  if (lat > 35 && lat < 72 && lng > -11 && lng < 40 && !inBalkans && !inWesternEurope) {
    regions.push('europe');
  }
  if (inBulgaria) regions.push('bulgaria');
  if (inGreece) regions.push('greece');
  if (inSerbia) regions.push('serbia');
  if (inMacedonia) regions.push('macedonia');
  if (inRomania) regions.push('romania');
  if (inTurkey) regions.push('turkey');
  if (inItaly) regions.push('italy');
  if (inCzechia) regions.push('czechia');
  if (inSlovakia) regions.push('slovakia');
  if (inGermany) regions.push('germany');
  if (inFrance) regions.push('france');
  if (inSpain) regions.push('spain');
  if (inPoland) regions.push('poland');
  if (inFinland) regions.push('finland');
  /* Not folded into inWesternEurope: Sweden's box overlaps Norway, and
     the broad 'europe' region must still load there. */
  if (lat > 55.0 && lat < 69.2 && lng > 10.5 && lng < 24.3) regions.push('sweden');
  if (inIceland) regions.push('iceland');
  if (inLithuania) regions.push('lithuania');

  // Middle East
  const inMiddleEast = lat > 29 && lat < 34.5 && lng > 34 && lng < 36.5;
  if (inMiddleEast) regions.push('middle-east');

  // Japan
  if (lat > 24 && lat < 46 && lng > 122 && lng < 154) regions.push('japan', 'japan-rivers', 'japan-parks');
  // Scenic bundle (upstream #576/#577/#579): each source's own box.
  if (lat > 45.75 && lat < 47.9 && lng > 5.9 && lng < 10.6) regions.push('meteoswiss');
  if (lat > 41.3 && lat < 49.1 && lng > -92.3 && lng < -82.3) regions.push('glerl');
  if (lat > 18.8 && lat < 49.5 && lng > -160.5 && lng < -66.5) regions.push('nps');
  if (lat > -25.2 && lat < -24.1 && lng > -70.9 && lng < -69.9) regions.push('eso');
  if (lat > 27.0 && lat < 58.9 && lng > -136.4 && lng < -70.4) regions.push('nps-parks');
  if (lat > 34.2 && lat < 35.9 && lng > 137.7 && lng < 139.6) regions.push('shizuoka');
  if (lat > 45.2 && lat < 46.4 && lng > -85.3 && lng < -84.1) regions.push('mackinac');
  if (lat > -41.9 && lat < -40.8 && lng > 174.2 && lng < 175.4) regions.push('wellington');
  if (lat > 48.7 && lat < 49.8 && lng > 19.3 && lng < 20.6) regions.push('topr');

  // Hong Kong
  if (lat > 22.1 && lat < 22.6 && lng > 113.8 && lng < 114.4) regions.push('hongkong');

  // Taiwan
  if (lat > 21.9 && lat < 25.3 && lng > 119.5 && lng < 122.1) regions.push('taiwan');

  // Thailand — mainland through the Gulf islands
  if (lat > 5.5 && lat < 20.5 && lng > 97.3 && lng < 105.7) regions.push('thailand');

  // Asia live webcams — spans West Asia (Turkey / Levant / Gulf) through Japan and Indonesia
  if (lat > -11 && lat < 46 && lng > 25 && lng < 155) regions.push('asia-live');

  // Asia (includes Middle East, SE Asia, overriding parts of china but that's ok they can both load)
  if ((lat > -10 && lat < 60 && lng > 60 && lng < 150)) regions.push('asia');
  // OpenCCTV across Asia — the countries with no open traffic-authority index
  // of their own. Split so a viewport over Jakarta does not also pay for Japan.
  if (lat > 18 && lat < 46 && lng > 73.5 && lng < 146) regions.push('eastasia');
  if (lat > -11 && lat < 24 && lng > 92 && lng < 130) regions.push('seasia');
  if (lat > 5 && lat < 56 && lng > 25 && lng < 92) regions.push('westasia');
  // Australia explicitly
  if (lat > -45 && lat < -10 && lng > 110 && lng < 155) regions.push('asia');
  // New Zealand (NZTA)
  if (lat > -47.5 && lat < -34 && lng > 166 && lng < 179) regions.push('newzealand');

  // Live webcams for regions with no traffic-authority feed of their own
  // Latin America + Caribbean (incl. Bermuda at 32.3N)
  if (lat > -56 && lat < 33 && lng > -119 && lng < -34) regions.push('latam-live');
  // Africa (Cape Verde in the west through Seychelles in the east)
  if (lat > -35 && lat < 36 && lng > -26 && lng < 57) regions.push('africa-live');
  // European gaps (Azores in the west through northern Norway)
  if (lat > 35 && lat < 72 && lng > -32 && lng < 32) regions.push('europe-live');

  /* Public webcams. The Dutch box is the one netherlands.ts filters on; the other
     three are drawn round what those arrays actually hold, Canaries and Nordkapp
     included, rather than round the continents in the abstract. */
  if (lat > 50.7 && lat < 53.7 && lng > 3.3 && lng < 7.3) regions.push('public-webcams-nl');
  if (lat > 27 && lat < 72 && lng > -18 && lng < 31) regions.push('public-webcams-europe');
  if (lat > 11 && lat < 52 && lng > -124 && lng < -59) regions.push('public-webcams-americas');
  if (lat > -35 && lat < 62 && lng > 30 && lng < 152) regions.push('public-webcams-rest');

  return regions.length > 0 ? regions : ['uk', 'us-east']; // Default fallback
}

/** How old the prebuilt world payload may get before a rebuild is kicked off. */
const PAYLOAD_REFRESH_MS = 5 * 60 * 1000;
const REBUILD_DELAY_MS = 2_000;
let rebuilding: Promise<void> | undefined;

function rebuildInBackground() {
  rebuilding ??= (async () => {
    /* Let the response that triggered this reach the client first. Refreshing
       48 regions is heavy, single-threaded work, and starting it inline made
       the first request after a restart take 13s to flush a payload that was
       already built and sitting in memory. */
    await new Promise(resolve => setTimeout(resolve, REBUILD_DELAY_MS));
    await collectRegions(ALL_REGIONS());
    rebuildPayload();
    await persistCatalogue();
  })().catch(error => { console.warn('[OSIRIS] Camera catalogue rebuild failed:', error); })
    .finally(() => { rebuilding = undefined; });
  return rebuilding;
}

/**
 * The bytes are already serialised and gzipped, so a request costs a buffer
 * write. An unchanged catalogue answers a returning visitor with a 304.
 */
function servePayload(request: Request, ready: Payload) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'public, max-age=60, stale-while-revalidate=600',
    'Vary': 'Accept-Encoding',
    'ETag': ready.etag,
  };
  if (request.headers.get('if-none-match') === ready.etag) return new Response(null, { status: 304, headers });

  if ((request.headers.get('accept-encoding') || '').includes('gzip')) {
    headers['Content-Encoding'] = 'gzip';
    return new Response(new Uint8Array(ready.gzip), { headers });
  }
  return new Response(new Uint8Array(ready.json), { headers });
}

export async function GET(request: Request) {
  try {
    await ensureRestored();
    const { searchParams } = new URL(request.url);
    const region = searchParams.get('region');
    const lat = parseFloat(searchParams.get('lat') || '0');
    const lng = parseFloat(searchParams.get('lng') || '0');
    const radius = parseFloat(searchParams.get('radius') || '10');

    let regionsToFetch: string[];

    if (region === 'all') {
      regionsToFetch = Object.keys(REGION_FETCHERS);
    } else if (region) {
      regionsToFetch = region.split(',').filter(r => r in REGION_FETCHERS);
    } else if (lat !== 0 || lng !== 0) {
      regionsToFetch = getRegionsForBounds(lat, lng, radius);
    } else {
      // Default: load all regions for global coverage
      regionsToFetch = Object.keys(REGION_FETCHERS);
    }

    if (regionsToFetch.length === ALL_REGIONS().length) {
      const ready = getPayload();
      if (ready) {
        void persistCatalogue();
        // Past its TTL, refresh behind the response rather than in front of it.
        /* An incomplete catalogue is chased straight away; a complete one is
           left alone until its regions actually go stale. */
        if (!ready.complete || Date.now() - ready.builtAt > PAYLOAD_REFRESH_MS) void rebuildInBackground();
        return servePayload(request, ready);
      }
    }

    const collected = await collectRegions(regionsToFetch);

    const allCameras: any[] = [];
    const sources: Record<string, number> = {};
    const pendingRegions = collected.pending;

    for (const region of regionsToFetch) {
      for (const cam of collected.cameras[region] ?? []) {
        allCameras.push(cam);
        sources[cam.source] = (sources[cam.source] || 0) + 1;
      }
    }

    /* Cache what was just assembled, so the next caller is served the
       prebuilt bytes instead of paying to build them again — and so the
       catalogue reaches disk even when no payload existed to begin with. */
    if (regionsToFetch.length === ALL_REGIONS().length) {
      const built = rebuildPayload();
      if (built) {
        void persistCatalogue();
        return servePayload(request, built);
      }
    }

    const cacheControl = pendingRegions.length > 0 || allCameras.length < 50
      ? 'no-store, max-age=0' 
      : 'public, s-maxage=300, stale-while-revalidate=600';

    return NextResponse.json({
      cameras: allCameras,
      total: allCameras.length,
      sources,
      regions: regionsToFetch,
      pendingRegions,
      timestamp: new Date().toISOString(),
    }, {
      headers: { 'Cache-Control': cacheControl },
    });
  } catch (error) {
    console.error('CCTV fetch error:', error);
    return NextResponse.json({ cameras: [], error: 'Failed' }, { status: 500 });
  }
}
