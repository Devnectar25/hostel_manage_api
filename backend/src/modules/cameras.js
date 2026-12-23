// CCTV cameras of a hostel, for the live view. The server only keeps each camera's address: the picture goes
// straight from the camera (or the NVR, or a stream gateway) to the browser, so it never passes through this server.
import { f } from '../../../shared/fields.js';
import { resource } from '../core/registry.js';

export const CAMERA_KINDS = [
  { value: 'hls', label: 'Live video (HLS, .m3u8)' },
  { value: 'mjpeg', label: 'Live picture (MJPEG)' },
  { value: 'snapshot', label: 'Still picture, refreshed (JPEG)' },
  { value: 'embed', label: 'Web player page (NVR or gateway)' },
];
const AREAS = ['main gate', 'entrance', 'reception', 'corridor', 'common area', 'mess', 'parking', 'outside', 'other'];

resource('cameras', {
  title: 'Camera', plural: 'Cameras', module: 'cameras', label: 't.name', search: ['area'], sort: 't.position, t.name', importable: true,
  unique: ['facility_id, name'], duplicate: 'This facility already has a camera with this name',
  fields: {
    name: f.text('Camera name', { required: true, max: 60, list: true, help: 'For example "Main gate" or "Block A ground floor"' }),
    area: f.select('Area', AREAS, { required: true, default: 'main gate', list: true, filter: true }),
    kind: f.select('Stream type', CAMERA_KINDS, { required: true, default: 'hls', list: true, filter: true, help: 'What the address below gives. Your camera, NVR or stream gateway (such as go2rtc or MediaMTX) lists the addresses it offers.' }),
    url: f.text('Stream address', { required: true, max: 600, pattern: '^https?://\\S+$', patternHint: 'must be a web address starting with https:// (or http://)', help: 'Use https://. Browsers block http:// cameras on a secure site. Use a viewer login with no admin rights if the address includes a password.' }),
    refresh: f.number('Refresh every (seconds)', { min: 1, max: 60, integer: true, default: 2, help: 'Only for still pictures' }),
    position: f.number('Order on screen', { min: 0, max: 999, integer: true, default: 0, list: true }),
    status: f.select('Status', ['active', 'inactive'], { default: 'active', list: true, filter: true }),
    notes: f.textarea('Notes', { max: 500 }),
  },
});
