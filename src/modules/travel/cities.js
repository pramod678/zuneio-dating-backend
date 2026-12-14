import ngeohash from 'ngeohash';

/**
 * Cities members can visit in travel mode. Built in, so no outside service learns where anyone plans to go.
 * One line per country: name | city,latitude,longitude; … To add a city, add it here: its code is made from
 * the two names, so existing codes never change.
 */
const LIST = `
Argentina|Buenos Aires,-34.60,-58.38;Córdoba,-31.42,-64.18
Australia|Sydney,-33.87,151.21;Melbourne,-37.81,144.96;Brisbane,-27.47,153.03;Perth,-31.95,115.86;Adelaide,-34.93,138.60
Austria|Vienna,48.21,16.37;Salzburg,47.80,13.04
Bahrain|Manama,26.23,50.59
Bangladesh|Dhaka,23.81,90.41;Chittagong,22.36,91.78
Belgium|Brussels,50.85,4.35;Antwerp,51.22,4.40
Bhutan|Thimphu,27.47,89.64
Brazil|São Paulo,-23.55,-46.63;Rio de Janeiro,-22.91,-43.17;Brasília,-15.79,-47.88;Salvador,-12.97,-38.50
Bulgaria|Sofia,42.70,23.32
Cambodia|Phnom Penh,11.56,104.92;Siem Reap,13.36,103.86
Canada|Toronto,43.65,-79.38;Vancouver,49.28,-123.12;Montreal,45.50,-73.57;Calgary,51.05,-114.07;Ottawa,45.42,-75.70
Chile|Santiago,-33.45,-70.67
China|Beijing,39.90,116.41;Shanghai,31.23,121.47;Guangzhou,23.13,113.26;Shenzhen,22.54,114.06
Colombia|Bogotá,4.71,-74.07;Medellín,6.24,-75.58
Costa Rica|San José,9.93,-84.08
Croatia|Zagreb,45.81,15.98;Split,43.51,16.44
Cyprus|Nicosia,35.19,33.38
Czechia|Prague,50.08,14.44
Denmark|Copenhagen,55.68,12.57
Egypt|Cairo,30.04,31.24;Alexandria,31.20,29.92
Estonia|Tallinn,59.44,24.75
Ethiopia|Addis Ababa,9.03,38.74
Finland|Helsinki,60.17,24.94
France|Paris,48.86,2.35;Lyon,45.76,4.84;Marseille,43.30,5.37;Nice,43.70,7.27
Georgia|Tbilisi,41.72,44.79
Germany|Berlin,52.52,13.40;Munich,48.14,11.58;Hamburg,53.55,9.99;Frankfurt,50.11,8.68;Cologne,50.94,6.96
Ghana|Accra,5.60,-0.19
Greece|Athens,37.98,23.73;Thessaloniki,40.64,22.94
Hong Kong|Hong Kong,22.32,114.17
Hungary|Budapest,47.50,19.04
Iceland|Reykjavík,64.15,-21.94
India|Ahmedabad,23.02,72.57;Bengaluru,12.97,77.59;Bhopal,23.26,77.41;Bhubaneswar,20.30,85.82;Chandigarh,30.73,76.78;Chennai,13.08,80.27;Coimbatore,11.02,76.96;Dehradun,30.32,78.03;Delhi,28.61,77.21;Goa,15.49,73.83;Guwahati,26.14,91.74;Hyderabad,17.39,78.49;Indore,22.72,75.86;Jaipur,26.91,75.79;Jodhpur,26.24,73.02;Kochi,9.93,76.27;Kolkata,22.57,88.36;Lucknow,26.85,80.95;Manali,32.24,77.19;Mumbai,19.08,72.88;Mysuru,12.30,76.64;Nagpur,21.15,79.09;Patna,25.59,85.14;Pondicherry,11.94,79.81;Pune,18.52,73.86;Rajkot,22.30,70.80;Rishikesh,30.09,78.27;Shimla,31.10,77.17;Srinagar,34.08,74.80;Surat,21.17,72.83;Thiruvananthapuram,8.52,76.94;Udaipur,24.59,73.71;Vadodara,22.31,73.18;Varanasi,25.32,82.97;Visakhapatnam,17.69,83.22
Indonesia|Jakarta,-6.21,106.85;Bali (Denpasar),-8.67,115.21;Yogyakarta,-7.80,110.37
Ireland|Dublin,53.35,-6.26;Cork,51.90,-8.47
Israel|Tel Aviv,32.09,34.78;Jerusalem,31.77,35.21
Italy|Rome,41.90,12.50;Milan,45.46,9.19;Florence,43.77,11.26;Venice,45.44,12.32;Naples,40.85,14.27
Japan|Tokyo,35.68,139.69;Osaka,34.69,135.50;Kyoto,35.01,135.77;Fukuoka,33.59,130.40;Sapporo,43.06,141.35
Jordan|Amman,31.95,35.93
Kazakhstan|Almaty,43.24,76.89
Kenya|Nairobi,-1.29,36.82;Mombasa,-4.04,39.67
Kuwait|Kuwait City,29.38,47.99
Laos|Vientiane,17.98,102.63
Latvia|Riga,56.95,24.11
Lebanon|Beirut,33.89,35.50
Lithuania|Vilnius,54.69,25.28
Luxembourg|Luxembourg City,49.61,6.13
Malaysia|Kuala Lumpur,3.14,101.69;Penang,5.41,100.33
Maldives|Malé,4.18,73.51
Malta|Valletta,35.90,14.51
Mauritius|Port Louis,-20.16,57.50
Mexico|Mexico City,19.43,-99.13;Guadalajara,20.67,-103.35;Cancún,21.16,-86.85;Monterrey,25.69,-100.32
Morocco|Casablanca,33.57,-7.59;Marrakesh,31.63,-7.99
Myanmar|Yangon,16.84,96.17
Nepal|Kathmandu,27.72,85.32;Pokhara,28.21,83.99
Netherlands|Amsterdam,52.37,4.90;Rotterdam,51.92,4.48;The Hague,52.08,4.30
New Zealand|Auckland,-36.85,174.76;Wellington,-41.29,174.78;Christchurch,-43.53,172.64
Nigeria|Lagos,6.52,3.38;Abuja,9.06,7.40
Norway|Oslo,59.91,10.75;Bergen,60.39,5.32
Oman|Muscat,23.59,58.41
Pakistan|Karachi,24.86,67.01;Lahore,31.55,74.34;Islamabad,33.68,73.05
Panama|Panama City,8.98,-79.52
Peru|Lima,-12.05,-77.04;Cusco,-13.53,-71.97
Philippines|Manila,14.60,120.98;Cebu,10.32,123.89
Poland|Warsaw,52.23,21.01;Kraków,50.06,19.94
Portugal|Lisbon,38.72,-9.14;Porto,41.15,-8.61
Qatar|Doha,25.29,51.53
Romania|Bucharest,44.43,26.10
Saudi Arabia|Riyadh,24.71,46.68;Jeddah,21.49,39.19
Serbia|Belgrade,44.79,20.45
Singapore|Singapore,1.35,103.82
Slovakia|Bratislava,48.15,17.11
Slovenia|Ljubljana,46.06,14.51
South Africa|Cape Town,-33.92,18.42;Johannesburg,-26.20,28.05;Durban,-29.86,31.03
South Korea|Seoul,37.57,126.98;Busan,35.18,129.08
Spain|Madrid,40.42,-3.70;Barcelona,41.39,2.17;Valencia,39.47,-0.38;Seville,37.39,-5.98
Sri Lanka|Colombo,6.93,79.86;Kandy,7.29,80.64
Sweden|Stockholm,59.33,18.07;Gothenburg,57.71,11.97
Switzerland|Zurich,47.38,8.54;Geneva,46.20,6.14
Taiwan|Taipei,25.03,121.57
Tanzania|Dar es Salaam,-6.79,39.21;Zanzibar,-6.16,39.19
Thailand|Bangkok,13.76,100.50;Chiang Mai,18.79,98.98;Phuket,7.88,98.39
Tunisia|Tunis,36.81,10.18
Türkiye|Istanbul,41.01,28.98;Ankara,39.93,32.86;Izmir,38.42,27.14
Uganda|Kampala,0.35,32.58
Ukraine|Kyiv,50.45,30.52;Lviv,49.84,24.03
United Arab Emirates|Dubai,25.20,55.27;Abu Dhabi,24.45,54.38
United Kingdom|London,51.51,-0.13;Manchester,53.48,-2.24;Birmingham,52.49,-1.89;Edinburgh,55.95,-3.19;Glasgow,55.86,-4.25;Belfast,54.60,-5.93;Cardiff,51.48,-3.18
United States|New York,40.71,-74.01;Los Angeles,34.05,-118.24;Chicago,41.88,-87.63;Houston,29.76,-95.37;Miami,25.76,-80.19;San Francisco,37.77,-122.42;Seattle,47.61,-122.33;Boston,42.36,-71.06;Washington DC,38.91,-77.04;Las Vegas,36.17,-115.14;Atlanta,33.75,-84.39;Dallas,32.78,-96.80;Denver,39.74,-104.99;Honolulu,21.31,-157.86;Austin,30.27,-97.74;Philadelphia,39.95,-75.17;San Diego,32.72,-117.16;New Orleans,29.95,-90.07
Uruguay|Montevideo,-34.90,-56.19
Uzbekistan|Tashkent,41.30,69.24
Vietnam|Ho Chi Minh City,10.82,106.63;Hanoi,21.03,105.85;Da Nang,16.05,108.20
`;

/** Other names people search for, by city or country code. */
const ALSO = {
  'india.bengaluru': 'Bangalore',
  'india.chennai': 'Madras',
  'india.delhi': 'New Delhi NCR',
  'india.goa': 'Panaji',
  'india.kochi': 'Cochin',
  'india.kolkata': 'Calcutta',
  'india.mumbai': 'Bombay',
  'india.mysuru': 'Mysore',
  'india.pondicherry': 'Puducherry',
  'india.thiruvananthapuram': 'Trivandrum',
  'india.vadodara': 'Baroda',
  'india.varanasi': 'Banaras Benares Kashi',
  'india.visakhapatnam': 'Vizag',
  'ukraine.kyiv': 'Kiev',
  'united-states.new-york': 'NYC',
  'vietnam.ho-chi-minh-city': 'Saigon',
  czechia: 'Czech Republic',
  netherlands: 'Holland',
  turkiye: 'Turkey',
  'united-arab-emirates': 'UAE',
  'united-kingdom': 'UK Britain',
  'united-states': 'USA America',
};

const slug = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** [{ code, name, country, also, geohash }]; the geohash is a ~5 km cell, like every stored location. */
export const CITIES = LIST.trim().split('\n').flatMap((line) => {
  const [country, cities] = line.split('|');
  return cities.split(';').map((entry) => {
    const [name, latitude, longitude] = entry.split(',');
    const code = `${slug(country)}.${slug(name)}`;
    return { code, name, country, also: [ALSO[code], ALSO[slug(country)]].filter(Boolean).join(' '), geohash: ngeohash.encode(Number(latitude), Number(longitude), 5) };
  });
});

const byCode = new Map(CITIES.map((c) => [c.code, c]));
export const cityByCode = (code) => byCode.get(code) ?? null;
